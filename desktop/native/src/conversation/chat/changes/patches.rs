use super::*;

pub(super) fn earliest_checkpoint_per_root(listed: &[Value]) -> Vec<Value> {
    let mut earliest: Vec<Value> = Vec::new();
    for checkpoint in listed {
        match earliest.iter_mut().find(|kept| kept["rootId"] == checkpoint["rootId"]) {
            Some(kept) if kept["number"].as_u64() > checkpoint["number"].as_u64() => *kept = checkpoint.clone(),
            Some(_) => {}
            None => earliest.push(checkpoint.clone()),
        }
    }
    earliest
}

pub(super) fn with_trailing_slash(directory: &str) -> String {
    match directory {
        "" => String::new(),
        _ => format!("{directory}/"),
    }
}

pub(super) fn rewrite_header_line(line: &str, from: &str, to: &str) -> String {
    let swap = |line: &str, marker: &str| line.replacen(&format!("{marker}{from}"), &format!("{marker}{to}"), 1);
    if line.starts_with("diff --git ") {
        return swap(&swap(line, "diff --git a/"), " b/");
    }
    if line.starts_with("Binary files ") {
        return swap(&swap(line, "Binary files a/"), " and b/");
    }
    match ["--- a/", "+++ b/", "rename from ", "rename to ", "copy from ", "copy to "]
        .into_iter()
        .find(|marker| line.starts_with(marker))
    {
        Some(marker) => swap(line, marker),
        None => line.to_owned(),
    }
}

pub(super) fn scope_patch(patch: &str, folder_in_repository: &str, label: &str) -> String {
    let (from, to) = (with_trailing_slash(folder_in_repository), with_trailing_slash(label));
    if from.is_empty() && to.is_empty() {
        return patch.to_owned();
    }
    let section_start = format!("diff --git a/{from}");
    let mut scoped = String::new();
    let (mut keeps_section, mut is_header) = (false, false);
    for line in patch.split_inclusive('\n') {
        if line.starts_with("diff --git ") {
            keeps_section = line.starts_with(&section_start);
            is_header = true;
        } else if line.starts_with("@@") {
            is_header = false;
        }
        match (keeps_section, is_header) {
            (false, _) => {}
            (true, true) => scoped += &rewrite_header_line(line, &from, &to),
            (true, false) => scoped += line,
        }
    }
    scoped
}

pub(super) fn parse_patches(patches: Vec<RepositoryPatch>) -> ParsedChanges {
    let options = DiffParseOptions::new().truncated_hunks(true);
    let mut parsed = ParsedChanges::default();
    for repository_patch in patches {
        parsed.truncated |= repository_patch.truncated;
        for folder in &repository_patch.folders {
            let folder_in_repository =
                folder.path.strip_prefix(&repository_patch.repository).unwrap_or_default().trim_matches('/');
            let scoped = scope_patch(&repository_patch.patch, folder_in_repository, &folder.label);
            let Ok(files) = DiffFile::parse_with(&scoped, options) else {
                parsed.truncated = true;
                continue;
            };
            let label_prefix = with_trailing_slash(&folder.label);
            for file in files {
                let in_folder = file.path().strip_prefix(label_prefix.as_str()).unwrap_or(file.path());
                parsed.absolute_paths.entry(file.path().clone()).or_insert_with(|| format!("{}/{in_folder}", folder.path));
                parsed.files.push(file);
            }
        }
    }
    parsed
}
