use super::*;

impl Scene {
    pub fn reorder(&mut self, indexes: &[usize], order: Order) {
        let mut ordered_elements: Vec<(bool, Value)> = std::mem::take(&mut self.elements)
            .into_iter()
            .enumerate()
            .map(|(index, element)| (indexes.contains(&index), element))
            .collect();
        for (is_selected, element) in &mut ordered_elements {
            if *is_selected {
                if element.get("index").is_some() {
                    element["index"] = Value::Null;
                }
                Self::touch(element);
            }
        }
        match order {
            Order::Back => ordered_elements.sort_by_key(|(is_selected, _)| !*is_selected),
            Order::Front => ordered_elements.sort_by_key(|(is_selected, _)| *is_selected),
            Order::Forward => {
                for index in (0..ordered_elements.len()).rev() {
                    if ordered_elements[index].0
                        && let Some(next) = (index + 1..ordered_elements.len())
                            .find(|&neighbor_index| !deleted(&ordered_elements[neighbor_index].1))
                        && !ordered_elements[next].0
                    {
                        let moved = ordered_elements.remove(index);
                        ordered_elements.insert(next, moved);
                    }
                }
            }
            Order::Backward => {
                for index in 0..ordered_elements.len() {
                    if ordered_elements[index].0
                        && let Some(previous) =
                            (0..index).rev().find(|&neighbor_index| !deleted(&ordered_elements[neighbor_index].1))
                        && !ordered_elements[previous].0
                    {
                        let moved = ordered_elements.remove(index);
                        ordered_elements.insert(previous, moved);
                    }
                }
            }
        }
        self.elements = ordered_elements.into_iter().map(|(_, element)| element).collect();
    }
}
