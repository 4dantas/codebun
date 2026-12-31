use super::*;

pub(super) fn read_file_header(line: &str, file: &mut PatchFile, cursor: &mut HunkCursor) {
    if let Some(rest) = line.strip_prefix("--- ") {
        if rest == "/dev/null" {
            file.created = true;
        } else if file.path.is_empty() {
            file.path = strip_side(rest);
        }
    } else if let Some(rest) = line.strip_prefix("+++ ") {
        if rest == "/dev/null" {
            file.deleted = true;
        } else {
            file.path = strip_side(rest);
        }
    } else if line.starts_with("Binary files ") || line == "GIT binary patch" {
        file.binary = true;
    } else if let Some(rest) = line.strip_prefix("@@ -") {
        let range = |part: &str| {
            let mut numbers = part.split(',').map(|number| number.parse::<usize>().unwrap_or(0));
            (numbers.next().unwrap_or(0), numbers.next().unwrap_or(1))
        };
        let mut parts = rest.split(' ');
        let (_, old_count) = range(parts.next().unwrap_or_default());
        let (new_start, new_count) = range(parts.next().unwrap_or_default().trim_start_matches('+'));
        (cursor.old_left, cursor.new_left) = (old_count, new_count);
        file.hunks.push(PatchHunk { new_start, ..PatchHunk::default() });
    }
}

pub fn parse_patch(patch: &str) -> Vec<PatchFile> {
    let mut files: Vec<PatchFile> = Vec::new();
    let mut cursor = HunkCursor { previous_marker: ' ', ..HunkCursor::default() };
    for line in patch.split('\n') {
        if let Some(rest) = line.strip_prefix("diff --git ") {
            let path = rest.rfind(" b/").map(|separator| strip_side(&rest[separator + 1..])).unwrap_or_default();
            files.push(PatchFile { path, ..PatchFile::default() });
            (cursor.old_left, cursor.new_left) = (0, 0);
            continue;
        }
        let Some(file) = files.last_mut() else { continue };
        if line.starts_with('\\') {
            if let Some(hunk) = file.hunks.last_mut() {
                cursor.drop_final_newline(hunk);
            }
        } else if cursor.is_inside_hunk() {
            if let Some(hunk) = file.hunks.last_mut() {
                cursor.take_line(line, hunk);
            }
        } else {
            read_file_header(line, file, &mut cursor);
        }
    }
    files
}
