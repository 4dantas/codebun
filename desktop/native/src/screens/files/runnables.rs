use tree_sitter::Node;

use super::symbols::MAX_PARSED_BYTES;

#[derive(Clone, Debug, PartialEq)]
pub struct Runnable {
    pub row: usize,
    pub name: String,
    pub is_suite: bool,
}

const JAVASCRIPT_TEST_CALLS: [&str; 2] = ["test", "it"];
const JAVASCRIPT_SUITE_CALLS: [&str; 1] = ["describe"];
const JAVASCRIPT_TEST_FILE_MARKERS: [&str; 4] = [".test.", ".spec.", "_test.", "_spec."];

pub fn runnables(language: &str, file_name: &str, text: &str) -> Vec<Runnable> {
    if text.len() > MAX_PARSED_BYTES || !has_runnables(language, file_name) {
        return Vec::new();
    }
    let Some(tree) = super::commands::parse(language, text) else { return Vec::new() };
    let mut found = Vec::new();
    let mut stack = vec![tree.root_node()];
    while let Some(node) = stack.pop() {
        if let Some(runnable) = runnable_at(language, node, text) {
            found.push(runnable);
        }
        let from = stack.len();
        stack.extend((0..node.child_count()).filter_map(|index| node.child(index as u32)));
        stack[from..].reverse();
    }
    found.sort_by_key(|runnable| runnable.row);
    found
}

fn has_runnables(language: &str, file_name: &str) -> bool {
    match language {
        "rust" | "python" => true,
        "go" => file_name.ends_with("_test.go"),
        "typescript" | "tsx" | "javascript" => JAVASCRIPT_TEST_FILE_MARKERS.iter().any(|marker| file_name.contains(marker)),
        _ => false,
    }
}

fn runnable_at(language: &str, node: Node, text: &str) -> Option<Runnable> {
    let named = match language {
        "rust" => rust_test(node, text),
        "python" => python_test(node, text),
        "go" => go_test(node, text),
        _ => javascript_test(node, text),
    }?;
    Some(Runnable { row: node.start_position().row, name: named.0, is_suite: named.1 })
}

fn node_text<'a>(node: Node, text: &'a str) -> &'a str {
    text.get(node.byte_range()).unwrap_or_default()
}

fn rust_test(node: Node, text: &str) -> Option<(String, bool)> {
    if node.kind() != "function_item" {
        return None;
    }
    let mut attribute = node.prev_named_sibling();
    while let Some(candidate) = attribute.filter(|candidate| candidate.kind() == "attribute_item") {
        let marker = node_text(candidate, text).trim_start_matches("#[").trim_end_matches(']').trim();
        let is_test_attribute =
            marker == "test" || marker.ends_with("::test") || marker.starts_with("test(") || marker.contains("::test(");
        let is_test = is_test_attribute || marker == "rstest";
        if is_test {
            let name = node.child_by_field_name("name")?;
            return Some((node_text(name, text).to_owned(), false));
        }
        attribute = candidate.prev_named_sibling();
    }
    None
}

fn python_test(node: Node, text: &str) -> Option<(String, bool)> {
    if node.kind() != "function_definition" {
        return None;
    }
    let name = node_text(node.child_by_field_name("name")?, text);
    if !name.starts_with("test") {
        return None;
    }
    let mut qualified = name.to_owned();
    let mut ancestor = node.parent();
    while let Some(parent) = ancestor {
        if parent.kind() == "class_definition" {
            qualified = format!("{}::{qualified}", node_text(parent.child_by_field_name("name")?, text));
        }
        ancestor = parent.parent();
    }
    Some((qualified, false))
}

fn go_test(node: Node, text: &str) -> Option<(String, bool)> {
    if node.kind() != "function_declaration" {
        return None;
    }
    let name = node_text(node.child_by_field_name("name")?, text);
    let after_prefix = name.strip_prefix("Test")?;
    let starts_new_word = after_prefix.chars().next().is_none_or(|first| !first.is_lowercase());
    let takes_testing_t = node.child_by_field_name("parameters").is_some_and(|parameters| node_text(parameters, text).contains("testing.T"));
    (starts_new_word && takes_testing_t).then(|| (name.to_owned(), false))
}

fn javascript_test(node: Node, text: &str) -> Option<(String, bool)> {
    if node.kind() != "call_expression" {
        return None;
    }
    let callee = node_text(node.child_by_field_name("function")?, text);
    let is_suite = JAVASCRIPT_SUITE_CALLS.contains(&callee);
    if !is_suite && !JAVASCRIPT_TEST_CALLS.contains(&callee) {
        return None;
    }
    let first_argument = node.child_by_field_name("arguments")?.named_child(0)?;
    let literal = node_text(first_argument, text);
    let is_string = matches!(first_argument.kind(), "string" | "template_string");
    let title = literal.get(1..literal.len().checked_sub(1)?)?;
    (is_string && !title.contains("${")).then(|| (title.to_owned(), is_suite))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn found(language: &str, file_name: &str, text: &str) -> Vec<(usize, String, bool)> {
        runnables(language, file_name, text).into_iter().map(|runnable| (runnable.row, runnable.name, runnable.is_suite)).collect()
    }

    #[test]
    fn rust_marks_functions_under_a_test_attribute() {
        let text = "fn helper() {}\n\n#[test]\nfn adds() {}\n\n#[tokio::test]\nasync fn waits() {}\n\n#[cfg(test)]\nfn not_a_test() {}\n";
        assert_eq!(found("rust", "a.rs", text), [(3, "adds".into(), false), (6, "waits".into(), false)]);
    }

    #[test]
    fn javascript_marks_tests_and_suites_in_test_files_only() {
        let text = "describe('math', () => {\n  test('adds', () => {});\n  it(`subtracts`, () => {});\n  test(dynamicName, () => {});\n});\n";
        assert_eq!(
            found("typescript", "math.test.ts", text),
            [(0, "math".into(), true), (1, "adds".into(), false), (2, "subtracts".into(), false)]
        );
        assert_eq!(found("typescript", "math.ts", text), []);
        assert_eq!(found("javascript", "a.spec.js", "it('x', () => {})\n").len(), 1);
    }

    #[test]
    fn python_marks_test_functions_with_their_class() {
        let text = "def helper():\n    pass\n\ndef test_top():\n    pass\n\nclass TestBox:\n    def test_inner(self):\n        pass\n";
        assert_eq!(found("python", "test_a.py", text), [(3, "test_top".into(), false), (7, "TestBox::test_inner".into(), false)]);
    }

    #[test]
    fn go_marks_test_functions_taking_testing_t() {
        let text = "package a\n\nfunc TestAdd(t *testing.T) {}\nfunc Testing(t *testing.T) {}\nfunc TestHelper(x int) {}\nfunc BenchmarkAdd(b *testing.B) {}\n";
        assert_eq!(found("go", "a_test.go", text), [(2, "TestAdd".into(), false)]);
        assert_eq!(found("go", "a.go", text), []);
    }
}
