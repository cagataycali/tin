# @tin/discord

Discord webhooks: text and embeds. Mentions are off by default (`allowed_mentions.parse = []`), so text from users or
a model cannot ping `@everyone`; allow specific users with `mentioning`. Content is cut to Discord's 2000
characters.

```
import "@tin/discord"

fn main() {
  let e = discord.card("Build", "passed", 0x57F287, [("tests", "2152"), ("time", "4m")])
  print(discord.send(env("DISCORD_WEBHOOK"), discord.as(discord.message("CI report", [e]), "tin-ci", "")))
  print(discord.say(env("DISCORD_WEBHOOK"), "hello from Tin"))
}
```

Reaches: net.fetch.
