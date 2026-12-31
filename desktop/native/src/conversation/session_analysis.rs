use crate::design::WindowScope;
use std::rc::Rc;

use gpui_kit::*;

use crate::host::model::Model;

pub(crate) type ShowAnalysisMessage = Rc<dyn Fn(i64, &mut Window, &mut App)>;

pub(crate) type OpenSessionAnalysis = fn(Entity<Model>, String, Option<ShowAnalysisMessage>, WindowScope<'_, App>);
