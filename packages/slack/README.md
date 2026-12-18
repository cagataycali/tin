# @tin/slack

Slack: post through an incoming webhook or `chat.postMessage`, build simple blocks, and verify the signature Slack
puts on requests to your app (v0, HMAC-SHA256, 5-minute replay window; tested against Slack's documented example).

```
import "@tin/slack"

fn main() {
  let msg = slack.message("Deploy finished", [slack.section("*tin.ad* is live :rocket:"), slack.context("main a2327da")])
  print(slack.webhook(env("SLACK_WEBHOOK_URL"), msg))
  print(slack.post(env("SLACK_BOT_TOKEN"), "#releases", msg))   // Ok(message ts)
  // in a request handler, with the raw body and the two headers:
  // slack.verify(env("SLACK_SIGNING_SECRET"), timestampHeader, signatureHeader, rawBody)
}
```

Reaches: net.fetch, clock.
