use super::model::{FileEntry, RootFolder, basename, dirname, is_inside};

pub fn top_level_paths(paths: &[String]) -> Vec<String> {
    let mut unique: Vec<String> = Vec::new();
    for path in paths {
        if !unique.contains(path) {
            unique.push(path.clone());
        }
    }
    unique.iter().filter(|path| !unique.iter().any(|parent| is_inside(path, parent))).cloned().collect()
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TransferError {
    RootOperation,
    Recursive,
    SameFolder,
    Collision,
    Duplicate,
    Unavailable,
}

impl TransferError {
    pub fn text(self, ui_locale: &'static str) -> &'static str {
        let (portuguese, english) = match self {
            Self::RootOperation => ("Selecione arquivos ou pastas dentro do projeto.", "Select files or folders inside the project."),
            Self::Recursive => ("Uma pasta não pode ser colocada dentro de si mesma.", "A folder cannot be placed inside itself."),
            Self::SameFolder => ("O item já está nesta pasta.", "The item is already in this folder."),
            Self::Collision => ("Já existe um item chamado {name} no destino.", "An item named {name} already exists at the destination."),
            Self::Duplicate => ("Os itens selecionados têm o mesmo nome: {name}.", "The selected items have the same name: {name}."),
            Self::Unavailable => ("Escolha uma pasta disponível do projeto.", "Choose an available project folder."),
        };
        crate::design::i18n::pick(ui_locale, portuguese, english)
    }
}

fn validate_transfer_source(from: &str, folder: &str, roots: &[RootFolder]) -> Result<(), (TransferError, String)> {
    let fail = |error| Err((error, String::new()));
    if roots.iter().any(|root| root.path == from) || !roots.iter().any(|root| root.available && is_inside(from, &root.path)) {
        return fail(TransferError::RootOperation);
    }
    if folder == from || is_inside(folder, from) {
        return fail(TransferError::Recursive);
    }
    if dirname(from) == folder {
        return fail(TransferError::SameFolder);
    }
    Ok(())
}

pub fn plan_transfer(
    paths: &[String],
    folder: &str,
    roots: &[RootFolder],
    entries: &[FileEntry],
) -> Result<Vec<(String, String)>, (TransferError, String)> {
    let fail = |error| Err((error, String::new()));
    if !roots.iter().any(|root| root.available && (root.path == folder || is_inside(folder, &root.path))) {
        return fail(TransferError::Unavailable);
    }
    let mut names: Vec<&str> = Vec::new();
    let mut transfers = Vec::new();
    let selected_paths = top_level_paths(paths);
    for from in &selected_paths {
        validate_transfer_source(from, folder, roots)?;
        let name = basename(from);
        if names.contains(&name) {
            return Err((TransferError::Duplicate, name.to_owned()));
        }
        if entries.iter().any(|destination_entry| destination_entry.name == name) {
            return Err((TransferError::Collision, name.to_owned()));
        }
        names.push(name);
        transfers.push((from.clone(), format!("{}/{name}", folder.trim_end_matches(['/', '\\']))));
    }
    Ok(transfers)
}

pub fn tabs_under<'a>(tabs: impl IntoIterator<Item = &'a String>, paths: &[String]) -> Vec<String> {
    tabs.into_iter()
        .filter(|tab| paths.iter().any(|path| *tab == path || is_inside(tab, path)))
        .cloned()
        .collect()
}

#[cfg(test)]
mod tests {
    use super::{TransferError, plan_transfer, top_level_paths, tabs_under};
    use crate::screens::files::model::{FileEntry, RootFolder};

    fn owned(paths: &[&str]) -> Vec<String> {
        paths.iter().map(|path| path.to_string()).collect()
    }

    fn roots() -> Vec<RootFolder> {
        vec![
            RootFolder { id: "1".into(), name: "r".into(), path: "/r".into(), available: true, repository: None },
            RootFolder { id: "2".into(), name: "off".into(), path: "/off".into(), available: false, repository: None },
        ]
    }

    #[test]
    fn parents_subsume_children_in_selection_order() {
        assert_eq!(top_level_paths(&owned(&["/r/b", "/r/a/x", "/r/a", "/r/b"])), owned(&["/r/b", "/r/a"]));
    }

    #[test]
    fn transfer_rejects_unavailable_recursive_and_conflicting_destinations() {
        let empty_destination: Vec<FileEntry> = vec![];
        assert_eq!(
            plan_transfer(&owned(&["/r/a/x", "/r/b"]), "/r/c", &roots(), &empty_destination),
            Ok(vec![("/r/a/x".into(), "/r/c/x".into()), ("/r/b".into(), "/r/c/b".into())])
        );
        let error = |paths: &[&str], folder: &str| plan_transfer(&owned(paths), folder, &roots(), &empty_destination).unwrap_err().0;
        assert_eq!(error(&["/r/a"], "/off/x"), TransferError::Unavailable);
        assert_eq!(error(&["/r"], "/r/c"), TransferError::RootOperation);
        assert_eq!(error(&["/off/a"], "/r/c"), TransferError::RootOperation);
        assert_eq!(error(&["/r/a"], "/r/a/b"), TransferError::Recursive);
        assert_eq!(error(&["/r/c/a"], "/r/c"), TransferError::SameFolder);
        assert_eq!(
            plan_transfer(&owned(&["/r/a/x", "/r/b/x"]), "/r/c", &roots(), &empty_destination),
            Err((TransferError::Duplicate, "x".into()))
        );
        let occupied_destination = vec![FileEntry { name: "b".into(), path: "/r/c/b".into(), directory: false }];
        assert_eq!(plan_transfer(&owned(&["/r/b"]), "/r/c", &roots(), &occupied_destination), Err((TransferError::Collision, "b".into())));
        assert!(TransferError::Collision.text("pt").contains("{name}"));
    }

    #[test]
    fn trash_touches_the_path_and_what_is_under_it() {
        let tabs = owned(&["/r/a/x", "/r/ab", "/r/a"]);
        assert_eq!(tabs_under(&tabs, &owned(&["/r/a"])), owned(&["/r/a/x", "/r/a"]));
    }
}
