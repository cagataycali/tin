// Agent-loop overhead: N prompts, each one model call -> one tool call -> one model call.
// A hand-written loop with the same steps as Tin's runtime and its offline "mock" model:
// the model reads numbers from the prompt, asks for a tool by name with JSON input,
// the loop runs the tool and sends the result back, the model answers with text.
// Standard library only, so the JSON wire format is written and read by hand.

enum Block {
    Text(String),
    ToolUse { id: String, name: String, input: String },
    ToolResult { #[allow(dead_code)] id: String, text: String },
}

struct Message { content: Vec<Block> }

struct Tool { name: &'static str, params: &'static [&'static str], run: fn(&[i64]) -> i64 }

const TOOLS: &[Tool] = &[Tool { name: "add", params: &["a", "b"], run: |x| x[0] + x[1] }];

fn numbers(text: &str) -> Vec<f64> {
    let (mut out, bytes) = (Vec::new(), text.as_bytes());
    let mut i = 0;
    while i < bytes.len() {
        let start = i;
        if bytes[i] == b'-' && i + 1 < bytes.len() && bytes[i + 1].is_ascii_digit() { i += 1; }
        if i < bytes.len() && bytes[i].is_ascii_digit() {
            while i < bytes.len() && (bytes[i].is_ascii_digit() || bytes[i] == b'.') { i += 1; }
            out.push(text[start..i].parse().unwrap());
        } else {
            i = start + 1;
        }
    }
    out
}

fn mock_model(messages: &[Message]) -> (Vec<Block>, bool) {
    let last = &messages[messages.len() - 1].content;
    let results: Vec<&str> = last.iter().filter_map(|b| if let Block::ToolResult { text, .. } = b { Some(text.as_str()) } else { None }).collect();
    if !results.is_empty() {
        return (vec![Block::Text(format!("mock: {}", results.join("; ")))], false);
    }
    let prompt: Vec<&str> = last.iter().filter_map(|b| if let Block::Text(t) = b { Some(t.as_str()) } else { None }).collect();
    let prompt = prompt.join("\n");
    let lower = prompt.to_lowercase();
    let mut named: Vec<&Tool> = TOOLS.iter().filter(|t| lower.contains(t.name)).collect();
    if named.is_empty() { named.push(&TOOLS[0]); }
    let mut nums = numbers(&prompt).into_iter();
    let calls = named.iter().enumerate().map(|(i, t)| {
        let fields: Vec<String> = t.params.iter().map(|p| format!("\"{}\":{}", p, nums.next().unwrap_or(0.0).round() as i64)).collect();
        Block::ToolUse { id: format!("mock_{}", i), name: t.name.to_string(), input: format!("{{{}}}", fields.join(",")) }
    }).collect();
    (calls, true)
}

/// Reads the integer fields of a flat JSON object, in the tool's parameter order.
fn parse_args(json: &str, params: &[&str]) -> Vec<i64> {
    params.iter().map(|p| {
        let key = format!("\"{}\":", p);
        let at = json.find(&key).unwrap() + key.len();
        let end = json[at..].find(|c| c == ',' || c == '}').unwrap() + at;
        json[at..end].parse().unwrap()
    }).collect()
}

fn run_agent(history: &mut Vec<Message>, prompt: String) -> String {
    history.push(Message { content: vec![Block::Text(prompt)] });
    for _ in 0..20 {
        let (content, wants_tools) = mock_model(history);
        if !wants_tools {
            return content.iter().filter_map(|b| if let Block::Text(t) = b { Some(t.as_str()) } else { None }).collect();
        }
        let mut results = Vec::new();
        for b in &content {
            if let Block::ToolUse { id, name, input } = b {
                let tool = TOOLS.iter().find(|t| t.name == name).unwrap();
                let out = (tool.run)(&parse_args(input, tool.params));
                results.push(Block::ToolResult { id: id.clone(), text: out.to_string() });
            }
        }
        history.push(Message { content });
        history.push(Message { content: results });
    }
    panic!("did not finish")
}

fn main() {
    let n = std::hint::black_box(50000);
    let mut total: i64 = 0;
    for i in 0..n {
        let mut history = Vec::new();
        let reply = run_agent(&mut history, format!("add {} and 1", i));
        total += reply[6..].parse::<i64>().unwrap();
    }
    println!("{} agent runs, {} tool calls, checksum {}", n, n, total);
}
