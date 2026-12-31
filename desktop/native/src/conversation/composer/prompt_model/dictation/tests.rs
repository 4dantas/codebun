use super::{CorrectionDictionary, MAX_ENTRIES};

fn taught(original: &str, edited: &str, times: usize) -> CorrectionDictionary {
    let mut dictionary = CorrectionDictionary::default();
    for _ in 0..times {
        dictionary.observe(original, edited);
    }
    dictionary
}

fn entry(source: &str, target: &str, examples: u32) -> (String, String, u32) {
    (source.to_owned(), target.to_owned(), examples)
}

#[test]
fn corrects_only_after_three_consistent_examples() {
    assert_eq!(taught("abra o code bom", "abra o CodeBun", 2).correct("code bom"), "code bom");
    let dictionary = taught("abra o code bom", "abra o CodeBun", 3);
    assert_eq!(dictionary.correct("  Code bom,  abra\no (code   bom)! "), "  CodeBun,  abra\no (CodeBun)! ");
    assert_eq!(dictionary.correct("code, bom e code\nbom"), "code, bom e code\nbom");
    assert_eq!(dictionary.correct("~/code bom.rs code bombom"), "~/code bom.rs code bombom");
}

#[test]
fn keeps_accents_and_sentence_capitals() {
    let dictionary = taught("Orsamento pronto", "Orçamento pronto", 3);
    assert_eq!(dictionary.correct("Orsamento. o orsamento é ótimo"), "Orçamento. o orçamento é ótimo");
    let accented = taught("a sessao abriu", "a sessão abriu", 3);
    assert_eq!(accented.correct("💬 sessao “sessao” São"), "💬 sessão “sessão” São");
}

#[test]
fn ignores_rewrites_numbers_tokens_links_and_unrelated_words() {
    let unsafe_edits = [
        ("faça isso agora por favor", "quero outra coisa completamente diferente hoje"),
        ("pague quatro reais", "pague quatorze reais"),
        ("porta 8080", "porta 8081"),
        ("veja exemplo.com agora", "veja exemplu.com agora"),
        ("use sk-abcdefgh agora", "use sk-abcdefgi agora"),
        ("rode /usr/binn agora", "rode /usr/bin agora"),
        ("mande fulano@casa.com", "mande fulana@casa.com"),
        ("apague o arquivo", "mantenha o arquivo"),
        ("Depois rode", "depois rode"),
        ("code bom", ""),
    ];
    for (original, edited) in unsafe_edits {
        assert_eq!(taught(original, edited, 3).entries(), Vec::new(), "{original}");
    }
}

#[test]
fn conflicting_targets_and_reversals_are_never_applied() {
    let mut dictionary = taught("code bom", "CodeBun", 3);
    dictionary.observe("code bom", "codebom");
    for _ in 0..3 {
        dictionary.observe("code bom", "CodeBun");
    }
    assert_eq!(dictionary.correct("code bom"), "code bom");
    let mut reversed = taught("sessao", "sessão", 3);
    reversed.observe("sessão", "sessao");
    assert_eq!(reversed.correct("sessao sessão"), "sessao sessão");
}

#[test]
fn a_source_the_user_keeps_is_forgotten() {
    let mut dictionary = taught("code bom", "CodeBun", 3);
    dictionary.observe("que code bom", "que code bom");
    assert_eq!(dictionary.correct("code bom"), "code bom");
    assert!(dictionary.entries().is_empty());
}

#[test]
fn roundtrip_keeps_counts_and_conflicts() {
    let mut dictionary = taught("abra o code bom", "abra o CodeBun", 2);
    dictionary.observe("a sessao", "a sessão");
    dictionary.observe("a sessao", "a seção");
    let mut restored = CorrectionDictionary::restore(dictionary.entries());
    assert_eq!(restored.entries(), dictionary.entries());
    restored.observe("abra o code bom", "abra o CodeBun");
    assert_eq!(restored.correct("code bom sessao"), "CodeBun sessao");
}

#[test]
fn restore_rejects_unsafe_entries_and_limits_memory() {
    let restored = CorrectionDictionary::restore(vec![
        entry("code bom", "rm -rf /", 9),
        entry("code  bom", "CodeBun", 9),
        entry("Code bom", "CodeBun", 9),
        entry("senha1", "senha2", 9),
        entry("exemplo", "exemplo.com", 9),
        entry("apague", "mantenha", 9),
        entry("", "", 9),
        entry(&"a".repeat(10_000), "aaaa", 9),
        entry("code bom", "CodeBun", u32::MAX),
    ]);
    assert_eq!(restored.entries(), vec![entry("code bom", "CodeBun", 3)]);
    let letters = |index: usize| -> String {
        [index / 676, index / 26 % 26, index % 26].map(|digit| char::from(b'a' + digit as u8)).iter().collect()
    };
    let flood = (0..MAX_ENTRIES + 50)
        .map(|index| entry(&format!("palavra{}", letters(index)), &format!("palavra{}s", letters(index)), 1))
        .collect();
    let mut full = CorrectionDictionary::restore(flood);
    assert_eq!(full.entries().len(), MAX_ENTRIES);
    full.observe("code bom", "CodeBun");
    assert_eq!(full.entries().len(), MAX_ENTRIES);
    assert!(full.entries().contains(&entry("code bom", "CodeBun", 1)));
}
