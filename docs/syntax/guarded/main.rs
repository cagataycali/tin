// let client = Client::new(api_key);

/// Send money. A person approves every call.
fn wire(to: &str, amount: i64) -> String {
    format!("sent {amount} to {to}")
}

const TOOLS: &[Tool] = &[Tool {
    name: "wire",
    description: "Send money. A person approves every call.",
    input_schema: r#"{"type": "object",
        "properties": {"to": {"type": "string"}, "amount": {"type": "integer"}},
        "required": ["to", "amount"]}"#,
}];
const GUARDED: &[&str] = &["wire"];

fn ask(client: &Client, prompt: &str) -> String {
    let mut messages = vec![Message { role: "user", content: vec![Block::Text(prompt.into())] }];
    loop {
        let reply = client.create("mock", TOOLS, &messages);
        messages.push(Message { role: "assistant", content: reply.content.clone() });
        if reply.stop_reason != "tool_use" {
            return reply.content.iter().filter_map(|b| match b { Block::Text(t) => Some(t.clone()), _ => None }).collect();
        }
        let mut results = vec![];
        for block in &reply.content {
            if let Block::ToolUse { id, name, input } = block {
                // approve() is your own UI; forget this check and the tool just runs
                let out = if GUARDED.contains(&name.as_str()) && !approve(name, input) {
                    "a person said no".to_string()
                } else {
                    wire(input["to"].as_str().unwrap(), input["amount"].as_i64().unwrap())
                };
                results.push(Block::ToolResult { tool_use_id: id.clone(), content: out });
            }
        }
        messages.push(Message { role: "user", content: results });
    }
}

fn main() {
    // nothing stops other code from calling wire("bob", 100) directly
    println!("{}", ask(&Client, "wire 100 to 'bob'"));
}
