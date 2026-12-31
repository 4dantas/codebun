use super::*;

pub fn task_tree<'a>(tasks: &[&'a Task], natives: &[&'a NativeAgent]) -> Vec<TreeRow<'a>> {
    struct Subtree<'a, 'trail> {
        own: Vec<&'a NativeAgent>,
        children: Vec<&'a Task>,
        trail: &'trail [Guide],
    }

    fn push_subtree_rows<'a>(
        Subtree { own, children, trail }: Subtree<'a, '_>,
        all: (&[&'a Task], &[&'a NativeAgent]),
        rows: &mut Vec<TreeRow<'a>>,
    ) {
        let count = own.len() + children.len();
        let first = own.len();
        let with = |guide| trail.iter().copied().chain([guide]).collect::<Vec<_>>();
        for (index, native) in own.into_iter().enumerate() {
            let guide = if index + 1 == count { Guide::Elbow } else { Guide::Tee };
            rows.push((with(guide), Member::Native(native)));
        }
        for (index, task) in children.into_iter().enumerate() {
            let last = first + index + 1 == count;
            rows.push((with(if last { Guide::Elbow } else { Guide::Tee }), Member::Task(task)));
            push_subtree_rows(
                Subtree {
                    own: all.1.iter().copied().filter(|agent| agent.actor_id == task.id).collect(),
                    children: all.0.iter().copied().filter(|child| child.parent_id == task.id && child.id != task.id).collect(),
                    trail: &with(if last { Guide::Blank } else { Guide::Line }),
                },
                all,
                rows,
            );
        }
    }
    let known = |id: &str| tasks.iter().any(|task| task.id == id);
    let mut rows = Vec::new();
    push_subtree_rows(
        Subtree {
            own: natives.iter().copied().filter(|agent| !known(&agent.actor_id)).collect(),
            children: tasks.iter().copied().filter(|task| !known(&task.parent_id)).collect(),
            trail: &[],
        },
        (tasks, natives),
        &mut rows,
    );
    rows
}

pub fn board<'a>(tasks: &'a [Task], natives: &'a [NativeAgent]) -> (Vec<TreeRow<'a>>, Vec<Member<'a>>) {
    let live: Vec<&Task> = tasks.iter().filter(|task| is_live(task)).collect();
    let running: Vec<&NativeAgent> = natives.iter().filter(|agent| agent.state == "running").collect();
    let mut finished: Vec<Member> = tasks
        .iter()
        .filter(|task| !is_live(task))
        .map(Member::Task)
        .chain(natives.iter().filter(|agent| agent.state != "running").map(Member::Native))
        .collect();
    finished.sort_by_key(|member| std::cmp::Reverse(member.ended()));
    (task_tree(&live, &running), finished)
}
