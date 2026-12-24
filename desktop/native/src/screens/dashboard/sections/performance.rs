use super::super::*;
use super::super::model::Performance;

const BYTES_PER_MIB: f64 = 1024. * 1024.;
const MILLISECONDS_PER_SECOND: f64 = 1000.;

fn fraction(count: u64, total: u64) -> String {
    if total == 0 { "—".into() } else { format!("{count} / {total}") }
}

fn latency(milliseconds: Option<f64>, locale: &str) -> String {
    match milliseconds {
        Some(duration) if duration >= MILLISECONDS_PER_SECOND => format_rounded_duration(duration),
        Some(duration) => format!("{} ms", format_integer(duration, locale)),
        None => "—".into(),
    }
}

impl DashboardPainter<'_> {
    pub(in crate::screens::dashboard) fn performance_section(&self, metrics: &Performance, previous: Option<&Performance>) -> Div {
        let heading = SectionHeading {
            title: self.translate("Desempenho", "Performance"),
            description: self.translate(
                "Medições locais. O p95 indica o tempo em que 95% das operações terminaram.",
                "Local measurements. The p95 is the time within which 95% of operations finished.",
            ),
        };
        let prior = previous.map(|period| self.performance_cards(period).collect::<Vec<_>>());
        let comparison = self.translate("Período anterior", "Previous period");
        let entries = self.performance_cards(metrics).enumerate().map(|(index, mut card)| {
            if let Some(earlier) = prior.as_ref().and_then(|cards| cards.get(index))
                && earlier.value.as_ref() != "—" && card.value.as_ref() != "—"
            {
                card = card.detail(Some(format!("{comparison} · {}", earlier.value)));
            }
            self.stat_card(card)
        });
        let cards = div()
            .grid()
            .grid_cols(4)
            .gap(px(12.))
            .children(entries);
        let mut body = div().flex().flex_col().gap(px(10.)).child(cards);
        if let Some(kills) = metrics.memory_kills {
            let label = self.translate("Processos encerrados por falta de memória", "Observed out-of-memory kills");
            body = body.child(self.mono_xs().child(format!("{label} · {kills}")));
        }
        self.section(heading, false, body)
    }

    fn performance_cards(&self, metrics: &Performance) -> impl Iterator<Item = StatCard> {
        self.goal_and_git(metrics).into_iter().chain(self.resources_and_queue(metrics))
    }

    fn goal_and_git(&self, metrics: &Performance) -> [StatCard; 4] {
        let theme = self.theme;
        let requests = metrics.git_commands + metrics.git_shared;
        let saved = if requests > 0 {
            format_percent(metrics.git_shared as f64 / requests as f64 * 100.)
        } else {
            "—".into()
        };
        [
            StatCard::new("History", theme.muted, self.translate("Turnos sem progresso", "Stalled Goal turns"),
                fraction(metrics.stalled_turns, metrics.goal_turns))
                .hint(format!("{} {}", metrics.automatic_turns, self.translate("turnos automáticos", "automatic turns"))),
            StatCard::new("Network", theme.accent, self.translate("Reconexões MCP", "MCP recoveries"),
                fraction(metrics.bridge_recoveries, metrics.bridge_failures))
                .hint(self.translate("Reconexões bem-sucedidas por tentativa", "Successful recoveries per attempt")),
            StatCard::new("ChevronsDownUp", theme.success, self.translate("Leituras Git evitadas", "Git reads saved"), saved)
                .hint(fraction(metrics.git_shared, requests))
                .detail((requests > 0).then(|| fraction(metrics.git_shared, requests))),
            StatCard::new("Clock", theme.muted, self.translate("Atualização Git · p95", "Git refresh · p95"),
                latency(metrics.git_p95_ms, self.locale))
                .hint(format!("{} {}", metrics.git_refreshes, self.translate("atualizações", "refreshes"))),
        ]
    }

    fn resources_and_queue(&self, metrics: &Performance) -> [StatCard; 4] {
        let theme = self.theme;
        let peak = metrics.peak_bytes
            .map(|bytes| format!("{} MiB", format_integer(bytes as f64 / BYTES_PER_MIB, self.locale)))
            .unwrap_or_else(|| "—".into());
        [
            StatCard::new("Database", theme.accent, self.translate("Pico de RSS por projeto", "Peak RSS per project"), peak)
                .hint(format!("{} {}", metrics.peak_builds, self.translate("comandos pesados simultâneos no pico", "peak concurrent heavy commands"))),
            StatCard::new("CircleAlert", theme.muted, self.translate("Pressão crítica", "Critical pressure"),
                fraction(metrics.critical_samples, metrics.resource_samples))
                .hint(self.translate("Amostras críticas da máquina durante a execução dos agentes", "Critical host samples while agents ran")),
            StatCard::new("ArrowRightLeft", theme.muted, self.translate("Espera na fila · p95", "Queue wait · p95"),
                latency(metrics.queue_p95_ms, self.locale))
                .hint(format!("{} {}", metrics.queue_samples, self.translate("tarefas iniciadas", "tasks started"))),
            StatCard::new("CheckCircle2", theme.success, self.translate("Tarefas concluídas", "Tasks completed"),
                fraction(metrics.completed_tasks, metrics.finished_tasks))
                .hint(self.translate("Concluídas com sucesso entre as tarefas encerradas", "Successful tasks among finished tasks")),
        ]
    }
}
