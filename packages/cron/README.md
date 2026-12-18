# @tin/cron

Cron schedules (5 fields, UTC): lists, ranges, steps, month and weekday names, `@hourly` … `@yearly`. Test a minute,
find the next runs, or run a job on schedule. As in Vixie cron, when both day fields are set a day matches if
either does.

```
import "@tin/cron"

fn main() {
  match cron.parse("*/15 9-17 * * mon-fri") {
    Ok(s) => {
      print(s.upcoming(cron.current(), 3).map((ms) => ms.map((m) => m.format())))
      // s.run((m) => { print("tick {m.format()}"); true })   // blocks: runs every 15 min in work hours
    }
    Err(why) => print(why)
  }
}
```

Reaches: clock.
