use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Assignment {
    pub red_class: String,
    pub duty_class: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ScheduleWeek {
    pub id: i64,
    pub week_number: i32,
    pub start_date: String,
    pub end_date: String,
    #[serde(default)]
    pub assignments: Vec<Assignment>,
}
