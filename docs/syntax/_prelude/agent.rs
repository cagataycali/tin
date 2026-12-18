// Offline stand-in for a Rust Anthropic client, with Tin's model: "mock" behaviour (see agent.py).
// Rust has no official SDK; real code would use reqwest + serde_json. These types mirror that shape
// (Value::as_i64 / as_str like serde_json) so the snippet reads like the real thing, std only.
#![allow(dead_code)]
use std::collections::HashMap;

#[derive(Clone, Debug)]
pub enum Value { Int(i64), Str(String) }
impl Value {
    pub fn as_i64(&self) -> Option<i64> { if let Value::Int(n) = self { Some(*n) } else { None } }
    pub fn as_str(&self) -> Option<&str> { if let Value::Str(s) = self { Some(s) } else { None } }
}
pub struct Tool { pub name: &'static str, pub description: &'static str, pub input_schema: &'static str }
#[derive(Clone)]
pub enum Block {
    Text(String),
    ToolUse { id: String, name: String, input: HashMap<String, Value> },
    ToolResult { tool_use_id: String, content: String },
}
#[derive(Clone)]
pub struct Message { pub role: &'static str, pub content: Vec<Block> }
pub struct Reply { pub content: Vec<Block>, pub stop_reason: &'static str }
pub struct Client;
pub fn approve(_tool: &str, _input: &HashMap<String, Value>) -> bool { true } // a person saying yes

impl Client {
    pub fn create(&self, _model: &str, tools: &[Tool], messages: &[Message]) -> Reply {
        let last = &messages[messages.len() - 1].content;
        let results: Vec<String> = last.iter().filter_map(|b| match b { Block::ToolResult { content, .. } => Some(content.clone()), _ => None }).collect();
        if !results.is_empty() {
            return Reply { content: vec![Block::Text(format!("mock: {}", results.join("; ")))], stop_reason: "end_turn" };
        }
        let prompt: String = last.iter().filter_map(|b| match b { Block::Text(t) => Some(t.as_str()), _ => None }).collect::<Vec<_>>().join(" ");
        let tool = tools.iter().find(|t| prompt.to_lowercase().contains(&t.name.to_lowercase())).unwrap_or(&tools[0]);
        let mut nums: Vec<i64> = prompt.split(|c: char| !(c.is_ascii_digit() || c == '-')).filter_map(|s| s.parse().ok()).collect();
        let mut words: Vec<String> = prompt.split('\'').skip(1).step_by(2).map(String::from).collect();
        nums.reverse(); words.reverse();
        // read `"name": {"type": "integer"|"string"}` pairs from the schema, in order
        let props = tool.input_schema.split("\"required\"").next().unwrap();
        let mut input = HashMap::new();
        for part in props.split("{\"type\": \"").skip(1) {
            let kind = part.split('"').next().unwrap();
            let before = &props[..props.find(part).unwrap() - "{\"type\": \"".len()];
            let key = before.trim_end().trim_end_matches(':').trim_end().trim_end_matches('"');
            let key = &key[key.rfind('"').map(|i| i + 1).unwrap_or(0)..];
            if key == "properties" || kind == "object" { continue }
            let v = if kind == "integer" { Value::Int(nums.pop().unwrap_or(0)) } else { Value::Str(words.pop().unwrap_or_default()) };
            input.insert(key.to_string(), v);
        }
        Reply { content: vec![Block::ToolUse { id: "mock_0".into(), name: tool.name.into(), input }], stop_reason: "tool_use" }
    }
}
