use std::collections::HashMap;

use serde_json::Value;

pub(super) type Draft = (String, Vec<Value>);

#[derive(Default)]
pub(super) struct DraftWrites {
    pending: HashMap<String, DraftWrite>,
    request_number: u64,
}

struct DraftWrite {
    draft: Draft,
    request_number: u64,
    is_saving: bool,
}

impl DraftWrites {
    pub(super) fn pending_draft(&self, conversation: &str) -> Option<&Draft> {
        self.pending.get(conversation).map(|write| &write.draft)
    }

    pub(super) fn start_write(&mut self, conversation: &str, draft: Draft, saved: &Draft) -> Option<u64> {
        let needs_write = match self.pending.get(conversation) {
            Some(write) => !write.is_saving || write.draft != draft,
            None => &draft != saved,
        };
        if !needs_write {
            return None;
        }
        self.request_number += 1;
        self.pending.insert(conversation.to_owned(), DraftWrite {
            draft,
            request_number: self.request_number,
            is_saving: true,
        });
        Some(self.request_number)
    }

    pub(super) fn complete_write(&mut self, conversation: &str, request_number: u64, succeeded: bool) -> bool {
        let Some(write) = self.pending.get_mut(conversation).filter(|write| write.request_number == request_number) else {
            return false;
        };
        if succeeded {
            self.discard_pending(conversation);
        } else {
            write.is_saving = false;
        }
        true
    }

    pub(super) fn discard_pending(&mut self, conversation: &str) {
        self.pending.remove(conversation);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_failed_write_stays_available_for_restore_and_retry() {
        let mut writes = DraftWrites::default();
        let saved = Draft::default();
        let written = ("rascunho".into(), vec![]);
        let initial = writes.start_write("first", written.clone(), &saved).unwrap();
        assert_eq!(writes.start_write("first", written.clone(), &saved), None);
        assert!(writes.complete_write("first", initial, false));
        assert_eq!(writes.pending_draft("first"), Some(&written));
        assert_eq!(writes.pending_draft("second"), None);

        let retry = writes.start_write("first", written, &saved).unwrap();
        assert!(writes.complete_write("first", retry, true));
        assert!(writes.pending_draft("first").is_none());
    }

    #[test]
    fn an_old_reply_cannot_forget_a_later_draft_or_undo_a_send() {
        let mut writes = DraftWrites::default();
        let saved = Draft::default();
        let initial = writes.start_write("session", ("old".into(), vec![]), &saved).unwrap();
        let newer = writes.start_write("session", saved.clone(), &saved).unwrap();
        assert!(!writes.complete_write("session", initial, true));
        assert_eq!(writes.pending_draft("session"), Some(&saved));

        writes.discard_pending("session");
        assert!(!writes.complete_write("session", newer, false));
        assert!(writes.pending_draft("session").is_none());
    }
}
