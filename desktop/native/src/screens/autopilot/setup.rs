use gpui_kit::component::Sizable as _;
use gpui_kit::component::spinner::Spinner;
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use serde_json::Value;

use crate::design::format::bytes_from_integer;
use crate::design::i18n::pick;
use crate::design::kit;
use crate::design::theme::Theme;

#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) enum Status {
    Unsupported,
    MissingPodman,
    NeedsInstall,
    NeedsSharedKernelConsent,
    Installing,
    Failed,
    Ready,
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Setup {
    pub(super) status: Status,
    pub(super) stage: usize,
    pub(super) shares_kernel: bool,
    pub(super) installed_bytes: Option<u64>,
    pub(super) failure: String,
}

const STAGES: [&str; 3] = ["runtime", "image", "test"];

pub(crate) fn read_setup(setup: &Value) -> Option<Setup> {
    let status = match setup["status"].as_str()? {
        "unsupported" => Status::Unsupported,
        "missingPodman" => Status::MissingPodman,
        "needsInstall" => Status::NeedsInstall,
        "needsSharedKernelConsent" => Status::NeedsSharedKernelConsent,
        "installing" => Status::Installing,
        "failed" => Status::Failed,
        "ready" => Status::Ready,
        _ => return None,
    };
    Some(Setup {
        status,
        stage: setup["stage"].as_str().and_then(|stage| STAGES.iter().position(|known| *known == stage)).unwrap_or(0),
        shares_kernel: setup["isolation"] == "sharedKernel",
        installed_bytes: setup["installedBytes"].as_u64(),
        failure: setup["failure"].as_str().unwrap_or_default().to_owned(),
    })
}

fn stage_label(stage: usize, locale: &str) -> &'static str {
    match STAGES[stage] {
        "runtime" => pick(locale, "Preparando a VM", "Preparing the VM"),
        "image" => pick(locale, "Montando a imagem", "Building the image"),
        _ => pick(locale, "Testando", "Testing"),
    }
}

impl Setup {
    pub(crate) fn is_installing(&self) -> bool {
        self.status == Status::Installing
    }

    pub(crate) fn current_stage(&self, locale: &str) -> String {
        format!("{} ({}/{})", stage_label(self.stage, locale), self.stage + 1, STAGES.len())
    }

    pub(crate) fn title(&self, locale: &str) -> &'static str {
        match self.status {
            Status::Unsupported => pick(locale, "Sem suporte neste computador", "Not supported on this computer"),
            Status::MissingPodman => pick(locale, "Falta um programa", "A program is missing"),
            Status::NeedsInstall => pick(locale, "Não instalado", "Not installed"),
            Status::NeedsSharedKernelConsent => pick(locale, "Confirme antes de instalar", "Confirm before installing"),
            Status::Installing => pick(locale, "Instalando…", "Installing…"),
            Status::Failed => pick(locale, "A instalação falhou", "Installation failed"),
            Status::Ready => pick(locale, "Pronto", "Ready"),
        }
    }

    pub(crate) fn description(&self, locale: &str) -> String {
        match self.status {
            Status::Unsupported => pick(
                locale,
                "O Autopiloto precisa de Linux em um computador compatível.",
                "Autopiloto needs Linux on a compatible computer.",
            )
            .to_owned(),
            Status::MissingPodman => pick(locale, "Instale o Podman e abra esta tela de novo.", "Install Podman and open this screen again.").to_owned(),
            Status::NeedsInstall => pick(
                locale,
                "O agente ganha uma tela própria, sem usar o seu computador.",
                "The agent gets its own screen, without using your computer.",
            )
            .to_owned(),
            Status::NeedsSharedKernelConsent => pick(
                locale,
                "Sem a microVM, a tela divide o núcleo do sistema com o seu computador.",
                "Without the microVM, the screen shares the system kernel with your computer.",
            )
            .to_owned(),
            Status::Installing => pick(locale, "Você pode continuar usando o CodeBun.", "You can keep using CodeBun.").to_owned(),
            Status::Failed if self.failure.is_empty() => pick(locale, "Tente de novo.", "Try again.").to_owned(),
            Status::Failed => self.failure.clone(),
            Status::Ready => match self.installed_bytes {
                Some(bytes) => pick(locale, "Ocupa {size} neste computador.", "Uses {size} on this computer.")
                    .replace("{size}", &bytes_from_integer(bytes, locale)),
                None => pick(locale, "Mencione @Autopiloto na conversa.", "Mention @Autopiloto in chat.").to_owned(),
            },
        }
    }

    pub(crate) fn needs_attention(&self) -> bool {
        matches!(self.status, Status::Unsupported | Status::MissingPodman | Status::NeedsSharedKernelConsent | Status::Failed)
    }

    fn progress_fraction(&self) -> f32 {
        (self.stage as f32 + 0.5) / STAGES.len() as f32
    }
}

pub(crate) fn progress_bar(setup: &Setup, theme: &Theme) -> Div {
    div()
        .w_full()
        .h(px(6.))
        .rounded(theme.radius_pill)
        .bg(theme.hover)
        .child(div().h_full().w(relative(setup.progress_fraction())).rounded(theme.radius_pill).bg(theme.accent))
}

pub(super) fn stage_list(setup: &Setup, locale: &str, theme: &Theme) -> Div {
    let steps = (0..STAGES.len()).map(|stage| {
        let is_current = stage == setup.stage;
        let mark = if is_current {
            Spinner::new().small().color(theme.accent).into_any_element()
        } else if stage < setup.stage {
            kit::icon("Check", theme.icon.sm, theme.success).into_any_element()
        } else {
            kit::icon("CircleDashed", theme.icon.sm, theme.subtle).into_any_element()
        };
        div()
            .flex()
            .items_center()
            .gap(px(8.))
            .child(div().size(theme.icon.md).flex_shrink_0().flex().items_center().justify_center().child(mark))
            .child(div().when(!is_current, |label| label.text_color(theme.muted)).child(stage_label(stage, locale)))
    });
    div().flex().flex_col().gap(px(8.)).children(steps).child(progress_bar(setup, theme))
}

#[cfg(test)]
mod tests {
    use super::{Status, read_setup};
    use serde_json::json;

    #[test]
    fn reads_the_setup_the_host_declares() {
        let installing = read_setup(&json!({"status": "installing", "stage": "image"})).unwrap();
        assert!(installing.is_installing());
        assert_eq!(installing.current_stage("pt"), "Montando a imagem (2/3)");
        assert_eq!(installing.progress_fraction(), 0.5);
        let shared = read_setup(&json!({"status": "needsSharedKernelConsent", "isolation": "sharedKernel"})).unwrap();
        assert_eq!((shared.status, shared.shares_kernel), (Status::NeedsSharedKernelConsent, true));
        assert_eq!(read_setup(&json!(null)), None);
        assert_eq!(read_setup(&json!({"status": "new"})), None);
    }
}
