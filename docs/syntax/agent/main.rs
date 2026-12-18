// let client = Client::new(api_key);

fn add(a: i64, b: i64) -> i64 {
    a + b
}

const TOOLS: &[Tool] = &[Tool {
    name: "add",
    description: "Add two integers.",
    input_schema: r#"{"type": "object",
        "properties": {"a": {"type": "integer"}, "b": {"type": "integer"}},
        "required": ["a", "b"]}"#,
}];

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
                let out = match name.as_str() {
                    "add" => add(input["a"].as_i64().unwrap(), input["b"].as_i64().unwrap()),
                    other => panic!("unknown tool {other}"),
                };
                results.push(Block::ToolResult { tool_use_id: id.clone(), content: out.to_string() });
            }
        }
        messages.push(Message { role: "user", content: results });
    }
}

fn main() {
    println!("{}", ask(&Client, "please add 19 and 23"));
}
