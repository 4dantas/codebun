use super::*;

fn message_anchors(blocks: &[Block]) -> Vec<i64> {
    blocks.iter().filter_map(|block| match &block.body {
        BlockBody::Row(row) if row.role == "user" && row.sender.is_none() => Some(row.id),
        BlockBody::Row(row) if row.role == "assistant" && !blocks::is_subagent_to_principal(row) => Some(row.id),
        _ => None,
    }).collect()
}

fn adjacent_message(anchors: &[i64], current: Option<i64>, forward: bool) -> Option<i64> {
    if forward {
        anchors.iter().copied().find(|id| current.is_some_and(|current| *id > current))
    } else {
        anchors.iter().copied().rev().find(|id| current.is_none_or(|current| *id < current))
    }
}

impl ChatView {
    pub(super) fn navigate_message(&mut self, forward: bool, cx: &mut Context<Self>) {
        let anchors = message_anchors(&self.blocks);
        let current = self.navigation_target.filter(|id| anchors.contains(id));
        if let Some(id) = adjacent_message(&anchors, current, forward) {
            self.reveal(id, cx);
        } else if forward {
            self.navigation_target = None;
            self.mark(None, cx);
            self.scroller.update(cx, |list, cx| list.scroll_to_end(cx));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::adjacent_message;

    #[test]
    fn navigation_skips_tool_rows_and_does_not_wrap() {
        let anchors = [3, 9, 11];
        assert_eq!(adjacent_message(&anchors, None, false), Some(11));
        assert_eq!(adjacent_message(&anchors, None, true), None);
        assert_eq!(adjacent_message(&anchors, Some(9), false), Some(3));
        assert_eq!(adjacent_message(&anchors, Some(3), true), Some(9));
        assert_eq!(adjacent_message(&anchors, Some(11), true), None);
    }
}
