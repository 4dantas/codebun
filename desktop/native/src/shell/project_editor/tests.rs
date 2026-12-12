use super::*;
use core::prelude::rust_2024::test;

#[test]
fn folder_reply_keeps_order_and_uses_the_hosts_removable_flag() {
    let folders = serde_json::from_value::<Vec<ProjectFolder>>(json!([
        {"id": "app", "name": "App", "path": "/app", "available": true, "primary": true, "removable": false},
        {"id": "docs", "name": "Docs", "path": "/docs", "available": false, "primary": false, "removable": true},
        {"id": "api", "name": "API", "path": "/api", "available": true, "primary": false, "removable": false}
    ])).unwrap();

    assert_eq!(
        folders
            .iter()
            .map(|folder| folder.name.as_str())
            .collect::<Vec<_>>(),
        ["App", "Docs", "API"]
    );
    assert!(folders[0].primary);
    assert!(!folders[1].available);
    assert_eq!(
        folders
            .iter()
            .map(ProjectFolder::removal_id)
            .collect::<Vec<_>>(),
        [None, Some("docs"), None]
    );
}

#[test]
fn folder_reply_requires_the_flags_and_accepts_an_empty_list() {
    assert!(
        serde_json::from_value::<Vec<ProjectFolder>>(
            json!([{"id": "app", "name": "App", "path": "/app"}])
        )
        .is_err()
    );
    assert!(
        serde_json::from_value::<Vec<ProjectFolder>>(json!([]))
            .unwrap()
            .is_empty()
    );
}

#[test]
fn only_a_changed_folder_list_is_reloaded_after_a_mutation() {
    let add = FolderChange::Add;
    assert_eq!(
        add.request("/app"),
        ("projectFolderAdd", json!({"path": "/app"}))
    );
    assert!(add.should_reload(&json!(true)));
    assert!(!add.should_reload(&json!(false)));

    let relocate = FolderChange::Relocate;
    assert_eq!(
        relocate.request("/app"),
        ("projectRelocate", json!({"path": "/app"}))
    );
    assert!(!relocate.should_reload(&Value::Null));
    assert!(relocate.should_reload(&json!({"path": "/new-app"})));

    let remove = FolderChange::Remove("docs".to_owned());
    assert_eq!(
        remove.request("/app"),
        ("projectFolderRemove", json!({"path": "/app", "id": "docs"}))
    );
    assert!(remove.should_reload(&Value::Null));
}
