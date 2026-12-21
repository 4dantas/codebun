macro_rules! text {
    ($($name:ident: $portuguese:literal, $english:literal;)*) => {
        $(pub fn $name(ui_locale: &'static str) -> &'static str { crate::design::i18n::pick(ui_locale, $portuguese, $english) })*
    };
}

text! {
    explorer: "Explorador", "Explorer";
    refresh: "Atualizar", "Refresh";
    collapse: "Recolher as pastas", "Collapse folders";
    options: "Opções do explorador", "Explorer options";
    navigation: "Navegação do explorador…", "Explorer navigation…";
    follow: "Acompanhar arquivo ativo", "Follow active file";
    preview_tabs: "Abrir arquivos em aba de prévia", "Open files in a preview tab";
    preview_help: "Clique duas vezes ou fixe a aba para mantê-la aberta. Editar também fixa a aba.", "Double-click or keep the tab open to retain it. Editing also keeps it open.";
    width_narrow: "Compacta", "Compact";
    width_default: "Padrão", "Default";
    width_wide: "Ampla", "Wide";
    none_title: "Nenhuma pasta aberta", "No folder opened";
    open_folder: "Abrir projeto…", "Open project…";
    open_file: "Abrir…", "Open…";
    root_unavailable: "indisponível", "unavailable";
    changed_one: "1 arquivo com alterações no Git", "1 file with Git changes";
    changed_many: "{count} arquivos com alterações no Git", "{count} files with Git changes";
    problems: "Erros: {errors} · Avisos: {warnings}", "Errors: {errors} · Warnings: {warnings}";
    syntax_error: "Erro de sintaxe", "Syntax error";
    error_lens: "Mostrar diagnósticos no fim da linha", "Show diagnostics at the end of the line";
    syntax_missing: "Falta `{kind}`", "Missing `{kind}`";
    mark_modified: "Modificado", "Modified";
    mark_added: "Adicionado", "Added";
    mark_untracked: "Novo, fora do Git", "New, not in Git";
    mark_renamed: "Renomeado", "Renamed";
    mark_deleted: "Excluído", "Deleted";
    mark_conflict: "Em conflito", "Conflict";
    filter_placeholder: "Filtrar…", "Filter…";
    filter_label: "Filtrar em {root}", "Filter in {root}";
    filter_empty: "Nenhum arquivo com esse nome.", "No file with that name.";
    changed_toggle: "Só arquivos alterados", "Changed files only";
    changed_empty: "Nada alterado desde o último commit.", "Nothing changed since the last commit.";
    ignored_toggle: "Mostrar ignorados pelo Git", "Show Git-ignored";
    new_file: "Novo arquivo", "New file";
    new_folder: "Nova pasta", "New folder";
    rename: "Renomear", "Rename";
    trash: "Mover para a lixeira", "Move to trash";
    trash_do: "Mover", "Move";
    name_invalid: "Nome inválido.", "Invalid name.";
    unsaved_first: "Salve {name} antes.", "Save {name} first.";
    loading: "Carregando…", "Loading…";
    call_hierarchy: "Mostrar hierarquia de chamadas", "Show call hierarchy";
    call_hierarchy_title: "Hierarquia de chamadas", "Call hierarchy";
    call_hierarchy_close: "Fechar (Esc)", "Close (Esc)";
    callers: "Quem chama", "Callers";
    callees: "O que chama", "Callees";
    call_hierarchy_unsupported: "O servidor de linguagem não oferece hierarquia de chamadas.", "The language server does not support call hierarchy.";
    call_hierarchy_failed: "Não foi possível carregar as chamadas.", "Could not load calls.";
    call_hierarchy_no_symbol: "Nenhum símbolo encontrado.", "No symbol found.";
    no_callers: "Nenhuma chamada recebida.", "No incoming calls.";
    no_callees: "Nenhuma chamada feita.", "No outgoing calls.";
    collapse_call_branch: "Recolher chamadas", "Collapse calls";
    expand_call_branch: "Expandir chamadas", "Expand calls";
    search_loading: "Buscando nomes…", "Searching names…";
    search_error: "Não foi possível buscar arquivos.", "Could not search files.";
    directory_error: "Não foi possível carregar {name}.", "Could not load {name}.";
    retry_load: "Tentar novamente", "Try again";
    move_to: "Mover para…", "Move to…";
    move_title: "Mover {count} item(ns)", "Move {count} item(s)";
    move_here: "Mover para esta pasta", "Move to this folder";
    up: "Pasta acima", "Parent folder";
    empty_folders: "Nenhuma subpasta.", "No subfolders.";
    copy: "Copiar", "Copy";
    cut: "Recortar", "Cut";
    paste: "Colar nesta pasta", "Paste into this folder";
    clipboard: "{count} item(ns) para {action}", "{count} item(s) to {action}";
    copied: "{count} item(ns) copiado(s).", "Copied {count} item(s).";
    moved: "{count} item(ns) movido(s).", "Moved {count} item(s).";
    moved_while_editing: "O arquivo foi movido enquanto você editava. O texto continua na aba original; use Salvar como… para guardar essas alterações.", "The file moved while you were editing. Your text remains in its original tab; use Save as… to keep those changes.";
    selection: "{count} item(ns) selecionado(s)", "{count} item(s) selected";
    select_all: "Selecionar todos", "Select all";
    clear_selection: "Limpar seleção", "Clear selection";
    busy: "Concluindo operação…", "Finishing operation…";
    copy_path_label: "Copiar caminho", "Copy path";
    copied_label: "Copiado", "Copied";
    trash_title: "Enviar {count} item(ns) para a lixeira?", "Send {count} item(s) to the trash?";
    trash_dirty: "Há {count} arquivo(s) com alterações não salvas dentro da seleção. Resolva todos antes de continuar.", "There are {count} file(s) with unsaved changes inside the selection. Resolve all of them before continuing.";
    trash_clean: "Os itens salvos irão para a lixeira do sistema.", "The saved items will go to the system trash.";
    unsaved_files: "Arquivos com alterações não salvas", "Files with unsaved changes";
    trash_save: "Salvar todos e enviar à lixeira", "Save all and send to trash";
    trash_discard: "Descartar alterações e enviar à lixeira", "Discard changes and send to trash";
    trash_failed_save: "Não foi possível salvar todos os arquivos. Os itens continuam no disco; revise os buffers antes de tentar novamente.", "Could not save all files. The items remain on disk; review the buffers before trying again.";
    trash_busy: "Resolvendo arquivos antes da lixeira…", "Resolving files before trashing…";
    pin: "Fixar aba", "Keep tab open";
    empty_title: "Nenhum arquivo aberto", "No file open";
    hint_quick_open: "Ir para um arquivo pelo nome", "Go to a file by name";
    hint_open_file: "Abrir um arquivo de qualquer lugar do disco", "Open a file from anywhere on disk";
    hint_agent: "Voltar para o agente", "Back to the agent";
    tab_close: "Fechar {name}", "Close {name}";
    tab_unsaved: "Alterações não salvas", "Unsaved changes";
    close_text: "{name} tem alterações não salvas.", "{name} has unsaved changes.";
    close_save: "Salvar e fechar", "Save and close";
    close_discard: "Descartar", "Discard";
    cancel: "Cancelar", "Cancel";
    command_close: "Fechar aba", "Close tab";
    close_others: "Fechar as outras abas", "Close other tabs";
    close_right: "Fechar as abas à direita", "Close tabs to the right";
    close_all: "Fechar todas as abas", "Close all tabs";
    split_to: "Abrir no outro painel", "Open in the other pane";
    resize: "Redimensionar o explorador", "Resize the explorer";
    editor_label: "Conteúdo de {name}", "Contents of {name}";
    save: "Salvar", "Save";
    wrap: "Quebrar linhas longas", "Wrap long lines";
    sticky: "Fixar cabeçalhos no topo", "Pin headers at the top";
    reveal: "Mostrar na árvore", "Reveal in tree";
    ask: "Perguntar ao agente", "Ask the agent";
    updated: "Atualizado do disco", "Updated from disk";
    conflict: "Este arquivo mudou no disco depois que você começou a editar.", "This file changed on disk after you started editing.";
    reload: "Recarregar", "Reload";
    keep: "Continuar editando", "Keep editing";
    overwrite: "Sobrescrever", "Overwrite";
    truncated: "Arquivo grande ({size}): só o começo, somente leitura.", "Large file ({size}): only the beginning, read-only.";
    binary: "Arquivo binário", "Binary file";
    error_title: "Não foi possível abrir o arquivo", "Could not open the file";
    retry: "Tentar de novo", "Try again";
    outside: "O arquivo fica fora deste projeto.", "The file is outside this project.";
    goto_line: "Ir para a linha", "Go to line";
    goto_placeholder: "linha[:coluna]", "line[:column]";
    position: "Ln {line}, Col {column}", "Ln {line}, Col {column}";
    selected: "({count} selecionados)", "({count} selected)";
    spaces: "Espaços: {width}", "Spaces: {width}";
    tabs: "Tabulação: {width}", "Tab size: {width}";
    plain: "Texto simples", "Plain text";
    history_title: "Histórico local", "Local history";
    code: "Código", "Code";
    preview: "Prévia", "Preview";
    split: "Dividir", "Split";
    draft_found: "Há um rascunho local de {date}. Recupere-o ou descarte-o para continuar.", "There is a local draft from {date}. Restore or discard it to continue.";
    draft_changed: "O arquivo no disco mudou desde o rascunho. A recuperação preserva as duas versões; salvar exigirá resolver o conflito.", "The file on disk changed since this draft. Recovery preserves both versions; saving requires resolving the conflict.";
    draft_restore: "Recuperar rascunho", "Restore draft";
    draft_discard: "Descartar rascunho", "Discard draft";
    draft_storage: "Não foi possível guardar o rascunho local. Mantenha esta aba aberta e salve o arquivo para preservar as alterações.", "Could not store the local draft. Keep this tab open and save the file to preserve your changes.";
    draft_missing: "O arquivo original não está disponível. Seu texto está preservado; salve uma cópia em outro caminho.", "The original file is unavailable. Your text is preserved; save a copy at another path.";
    outside_access_lost: "{name} fica fora do projeto e o acesso a ele se perdeu. Abra-o por Arquivo › Abrir… e salve de novo; o texto continua guardado.", "{name} is outside the project and access to it was lost. Open it through File › Open… and save again; your text is kept.";
    save_as: "Salvar como…", "Save as…";
    saved_as: "Cópia salva em {path}.", "Copy saved at {path}.";
    draft_pending: "Recupere ou descarte o rascunho antes de salvar.", "Restore or discard the draft before saving.";
    drawing_pending: "Desenho não salvo: salve (Ctrl+S) antes de editar o código.", "Unsaved drawing: save (Ctrl+S) before editing the code.";
    save_as_title: "Salvar uma cópia", "Save a copy";
    save_as_name: "Nome do arquivo", "File name";
    save_as_help: "Escolha o nome do arquivo. Na próxima etapa, selecione a pasta no diálogo do sistema. Arquivos existentes não serão substituídos.", "Choose the file name. Next, select a folder in the system dialog. Existing files will not be replaced.";
    save_as_folder: "Escolher pasta…", "Choose folder…";
    save_as_invalid: "Digite um nome de até 255 bytes, sem barras ou caracteres de controle. O nome não pode ser . ou ..", "Enter a name of up to 255 bytes, without slashes or control characters. The name cannot be . or ..";
    no_preview: "Pré-visualização indisponível", "Preview unavailable";
    open_external: "Abrir externamente", "Open externally";
    kind_type: "Tipo", "Type";
    kind_function: "Função", "Function";
    kind_method: "Método", "Method";
    kind_module: "Módulo", "Module";
    kind_section: "Seção", "Section";
    outline: "Estrutura do arquivo", "File outline";
    symbols_jump: "Ir para símbolo", "Go to Symbol";
    symbols_filter: "Filtrar símbolos", "Filter symbols";
    symbols_empty: "Nenhum símbolo disponível.", "No symbols available.";
    symbols_no_match: "Nenhum símbolo encontrado.", "No matching symbols.";
    replace_toggle: "Buscar e substituir nos arquivos", "Find and replace in files";
    search_find: "Buscar", "Find";
    replace_with: "Substituir por", "Replace with";
    counted_in_files: "{counted} em {files}", "{counted} in {files}";
    occurrence_one: "1 ocorrência", "1 occurrence";
    occurrence_many: "{count} ocorrências", "{count} occurrences";
    file_one: "1 arquivo", "1 file";
    file_many: "{count} arquivos", "{count} files";
    hunk_one: "1 trecho", "1 hunk";
    hunk_many: "{count} trechos", "{count} hunks";
    replace_empty: "Nada encontrado.", "Nothing found.";
    replace_dismiss: "Deixar {name} de fora", "Leave {name} out";
    search_review: "Revisar substituições", "Review replacements";
    search_title: "Revisar antes de substituir", "Review before replacing";
    search_scope: "Todas as ocorrências nos {files} arquivos listados. Arquivos fora da lista não serão alterados.", "All occurrences in the {files} listed files. Files outside this list will not change.";
    search_scope_one: "Todas as ocorrências no arquivo listado. Arquivos fora da lista não serão alterados.", "All occurrences in the listed file. Files outside this list will not change.";
    search_counts: "Substituições: {count} · Arquivos: {files}", "Replacements: {count} · Files: {files}";
    search_apply: "Confirmar substituições", "Confirm replacements";
    search_nothing: "Nenhuma alteração nesta prévia.", "No changes in this preview.";
    search_hint: "Digite pelo menos 2 caracteres para buscar no código.", "Type at least 2 characters to search code.";
    search_dirty: "Salve ou descarte as edições dos arquivos envolvidos antes de continuar.", "Save or discard edits in the affected files before continuing.";
    search_undo: "Desfazer substituição", "Undo replacement";
    search_undone: "Substituição desfeita.", "Replacement undone.";
    search_capped: "A lista mostra até 100 linhas e 5 por arquivo. A prévia conta todas as ocorrências apenas nos arquivos listados.", "The list shows up to 100 lines and 5 per file. The preview counts all occurrences only in listed files.";
    project_loading: "Buscando no projeto…", "Searching the project…";
    project_error: "Não foi possível buscar no projeto.", "Could not search the project.";
    search_changed: "A busca mudou. Gere outra prévia.", "The search changed. Generate another preview.";
}

fn counted(count: u64, one: &str, many: &str) -> String {
    if count == 1 { one.to_owned() } else { many.replace("{count}", &count.to_string()) }
}

fn in_files(counted: String, files: u64, ui_locale: &'static str) -> String {
    let files = self::counted(files, file_one(ui_locale), file_many(ui_locale));
    counted_in_files(ui_locale).replace("{counted}", &counted).replace("{files}", &files)
}

pub fn occurrences_in_files(occurrences: u64, files: u64, ui_locale: &'static str) -> String {
    in_files(counted(occurrences, occurrence_one(ui_locale), occurrence_many(ui_locale)), files, ui_locale)
}

pub fn hunks_in_files(hunks: u64, files: u64, ui_locale: &'static str) -> String {
    in_files(counted(hunks, hunk_one(ui_locale), hunk_many(ui_locale)), files, ui_locale)
}

pub fn copy_path(ui_locale: &'static str, was_copied: bool) -> &'static str {
    if was_copied { copied_label(ui_locale) } else { copy_path_label(ui_locale) }
}
