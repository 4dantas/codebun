use super::*;

impl Store {
    pub(super) fn apply_transcript(&mut self, delta: TranscriptDelta) -> Changed {
        if self.conversation_id().is_some_and(|id| id != delta.conversation_id) {
            return Changed::default();
        }
        if let Some(sequence) = delta.sequence {
            if self.transcript_sequence.is_some_and(|previous| sequence <= previous) {
                return Changed::default();
            }
            if !delta.reset
                && (self.is_transcript_resync_pending
                    || self.transcript_sequence.and_then(|previous| previous.checked_add(1)) != Some(sequence))
            {
                return self.request_transcript_resync();
            }
        }
        if !self.can_apply_transcript_appends(&delta) {
            return self.request_transcript_resync();
        }
        Changed { transcript: self.merge_transcript(delta), ..Changed::default() }
    }

    pub(super) fn request_transcript_resync(&mut self) -> Changed {
        let transcript_resync = !self.is_transcript_resync_pending;
        self.is_transcript_resync_pending = true;
        Changed { transcript_resync, ..Changed::default() }
    }

    pub(super) fn can_apply_transcript_appends(&self, delta: &TranscriptDelta) -> bool {
        if delta.appends.is_empty() {
            return true;
        }
        let first_visible_id = delta.first_visible_message_id.unwrap_or(i64::MIN);
        let is_ordered_delta =
            !delta.reset && delta.sequence.is_some() && delta.appends.windows(2).all(|pair| pair[0].id < pair[1].id);
        if !is_ordered_delta {
            return false;
        }
        delta.appends.iter().all(|append| {
            let row_index = self.rows.partition_point(|row| row.id < append.id);
            let Some(row) = self.rows.get(row_index) else { return false };
            let is_visible = row.id == append.id && row.id >= first_visible_id;
            let can_append =
                row.conversation_id == delta.conversation_id && matches!(row.role.as_str(), "assistant" | "reasoning");
            is_visible && can_append && !append.text.is_empty() && !delta.rows.iter().any(|row| row.id == append.id)
        })
    }

    pub(super) fn merge_transcript(&mut self, delta: TranscriptDelta) -> bool {
        self.transcript_sequence = delta.sequence;
        let first_visible_id = delta.first_visible_message_id.unwrap_or(i64::MIN);
        let mut changed = false;
        if let Some(has_earlier) = delta.has_earlier.or(delta.reset.then_some(false))
            && has_earlier != self.has_earlier_messages
        {
            self.has_earlier_messages = has_earlier;
            changed = true;
        }
        if delta.reset {
            self.is_transcript_resync_pending = false;
            changed |= !self.rows.is_empty();
            self.rows.clear();
        } else {
            let expired_count = self.rows.partition_point(|row| row.id < first_visible_id);
            if expired_count > 0 {
                self.rows.drain(..expired_count);
                changed = true;
            }
        }
        for row in delta.rows {
            if row.id < first_visible_id {
                continue;
            }
            let row_index = self.rows.partition_point(|existing_row| existing_row.id < row.id);
            match self.rows.get(row_index) {
                Some(existing_row) if **existing_row == row => continue,
                Some(existing_row) if existing_row.id == row.id => self.rows[row_index] = Arc::new(row),
                _ => self.rows.insert(row_index, Arc::new(row)),
            }
            changed = true;
        }
        for append in delta.appends {
            let row_index = self.rows.partition_point(|row| row.id < append.id);
            Arc::make_mut(&mut self.rows[row_index]).text.push_str(&append.text);
            changed = true;
        }
        changed
    }
}
