
use super::*;

fn sent(prompts: &[&str]) -> Vec<String> {
    prompts.iter().map(|prompt| (*prompt).to_owned()).collect()
}

#[test]
fn long_text_continues_with_the_phrase_the_user_writes_most() {
    let model = PromptModel::trained(&sent(&[
        "depois disso rode os testes e me mostre o resultado real",
        "corrija o bug, rode os testes e confira o build.\nObrigado",
        "no fim rode os testes e confira o build. Depois commite",
    ]));
    let long_text = "Ajuste o layout da barra lateral para mostrar as sessões arquivadas e no final rode os testes ";
    assert_eq!(model.continuation(long_text, 0.4).as_deref(), Some("e confira o build."));
    assert_eq!(model.continuation("Antes de tudo, me mostre o res", 0.4).as_deref(), Some("ultado real"));
}

#[test]
fn a_capital_at_the_start_of_a_sentence_does_not_leak_into_the_middle() {
    let model = PromptModel::trained(&sent(&["Zarpe de novo. Zarpe agora", "depois zarpe o navio", "Zarpe o navio agora"]));
    assert_eq!(model.surfaces[model.ids["zarpe"] as usize], "zarpe");
    assert_eq!(model.continuation("primeiro ancore, depois zarpe ", 0.).as_deref(), Some("o navio agora"));
}

#[test]
fn a_new_user_gets_suggestions_from_the_seed_prompts() {
    let model = PromptModel::trained(&[]);
    assert!(model.continuation("Escreva testes ", 0.).is_some());
    assert!(model.continuation("Write tests ", 0.).is_some());
    assert_eq!(model.continuation("", 0.), None);
    assert_eq!(model.continuation("   ", 0.), None);
}

#[test]
fn learning_a_sent_prompt_changes_the_next_suggestion() {
    let mut model = PromptModel::trained(&[]);
    let before = model.continuation("zarpe o navio ", 0.);
    model.learn_sent("zarpe o navio rumo ao porto norte");
    assert_eq!(before, None);
    assert_eq!(model.continuation("zarpe o navio ", 0.4).as_deref(), Some("rumo ao porto norte"));
    assert_eq!(model.continuation("Zarpe o navio rumo ao p", 0.4).as_deref(), Some("orto norte"));
    model.learn_sent("zarpe a escuna e depois volte para o cais antes da maré baixar");
    assert_eq!(model.continuation("zarpe a escuna ", 0.4).as_deref(), Some("e depois volte"));
}

#[test]
fn unsure_continuations_and_secrets_are_not_suggested() {
    let model = PromptModel::trained(&sent(&[
        "use a chave sk-proj-abcdefghijklmnop123456 no teste",
        "quero zarpar para lisboa",
        "quero zarpar para recife",
    ]));
    assert_eq!(model.continuation("quero zarpar para ", 0.6), None);
    assert!(model.continuation("quero zarpar para ", 0.4).is_some());
    assert_eq!(model.continuation("use a chave ", 0.4), None);
    assert!(looks_secret("ghp_0123456789abcdefghij"));
    assert!(looks_secret("3f9a7c1e5b2d4086a1c3e5f7091b2d4f"));
    assert!(!looks_secret("prompt_suggestions.rs"));
    assert!(!looks_secret("desenvolvimento"));
}

#[test]
fn previous_turn_changes_the_choice_without_becoming_a_completion() {
    let model = PromptModel::trained(&sent(&[
        "Ao entrar com senha, quero que você revise o login",
        "Se a senha expirar, quero que você revise o login",
        "Ao usar o microfone no ditado, quero que você melhore a transcrição",
    ]));
    let predict = |topic: &str| {
        let hints = ContextHints { topic: topic.into(), ..Default::default() };
        model.predict("Quero que você ", &hints, &Ranker::default()).unwrap().suffix
    };
    assert_eq!(predict("microfone no ditado"), "melhore a transcrição");
    assert_eq!(predict("senha"), "revise o login");
    assert_eq!(predict(""), "revise o login");
}

#[test]
fn project_and_session_win_over_equally_frequent_global_examples() {
    let model = PromptModel::from_history(vec![
        ("abra meu editor favorito".into(), Scope::Personal),
        ("abra meu projeto local".into(), Scope::Project),
    ]);
    assert_eq!(model.continuation("abra meu ", 0.4).as_deref(), Some("projeto local"));
    let mut current = model;
    current.learn_sent("abra meu terminal agora");
    assert_eq!(current.continuation("abra meu ", 0.4).as_deref(), Some("terminal agora"));
}

#[test]
fn longer_context_and_boundaries_keep_distinct_requests_apart() {
    let model =
        PromptModel::trained(&sent(&["no backend preciso que você rode os testes", "na interface preciso que você revise o login"]));
    assert_eq!(model.continuation("na interface preciso que você ", 0.4).as_deref(), Some("revise o login"));
    assert_eq!(model.continuation("na interface preciso que você revise o login ", 0.4), None);
}

#[test]
fn vocabulary_only_completes_unambiguous_non_secret_prefixes() {
    let model = PromptModel::default();
    let mut hints = ContextHints { topic: String::new(), vocabulary: vec!["CodeBun".into(), "sk-proj-secret123456".into()] };
    assert_eq!(model.predict("Abra Code", &hints, &Ranker::default()).unwrap().suffix, "Bun");
    assert!(model.predict("use sk-", &hints, &Ranker::default()).is_none());
    hints.vocabulary.push("CodeGraph".into());
    assert!(model.predict("Abra Code", &hints, &Ranker::default()).is_none());
}

#[test]
fn sensitive_lines_do_not_enter_the_prediction_history() {
    let model = PromptModel::from_history(vec![
        ("lembre meu banco postgres://admin:S3nh4@db/prod".into(), Scope::Personal),
        ("configure o acesso DB_PASSWORD=Sup3rS3cr3t".into(), Scope::Project),
        ("use a senha: abcDEF123\nabra meu terminal agora".into(), Scope::Session),
    ]);
    for prefix in ["lembre meu banco ", "configure o acesso ", "use a senha: "] {
        assert_eq!(model.continuation(prefix, 0.4), None);
    }
    assert_eq!(model.sent, vec![("abra meu terminal agora".into(), Scope::Session)]);
}

#[test]
fn rejecting_the_first_visible_word_does_not_block_unrelated_phrases() {
    let model = PromptModel::trained(&sent(&["vamos ao porto norte", "zarpe ao porto sul"]));
    let mut ranker = Ranker::default();
    let hints = ContextHints::default();
    let prediction = model.predict("vamos ao porto", &hints, &ranker).unwrap();
    assert_eq!(prediction.suffix, " norte");
    for _ in 0..3 {
        ranker.observe(prediction.evaluate(0, false));
    }
    assert!(model.predict("vamos ao porto ", &hints, &ranker).is_none());
    assert_eq!(model.predict("zarpe ao porto ", &hints, &ranker).unwrap().suffix, "sul");
}

#[test]
fn language_cues_prefer_the_matching_continuation() {
    let model =
        PromptModel::trained(&sent(&["please can you check CodeBun modules and tests", "quero que você veja CodeBun arquivos e testes"]));
    assert_eq!(model.continuation("o que você acha de CodeBun ", 0.).as_deref(), Some("arquivos e testes"));
    assert_eq!(model.continuation("please look at CodeBun ", 0.).as_deref(), Some("modules and tests"));
}

#[test]
fn rolling_history_releases_expired_sentences() {
    let mut history = vec![("entradas numeradas".to_string(), Scope::Session); MAX_HISTORY - 1];
    history.push(("minha frase expirada".into(), Scope::Personal));
    let mut model = PromptModel::from_history(history);
    model.learn_sent("quero navegar agora");
    assert_eq!(model.sent.len(), MAX_HISTORY);
    assert!(!model.ids.contains_key("expirada"));
    assert_eq!(model.continuation("quero navegar ", 0.4).as_deref(), Some("agora"));
}
