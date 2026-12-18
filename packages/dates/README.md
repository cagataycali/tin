# @tin/dates

Dates for people, on top of `std/time`: relative times, names, ISO weeks, business days, and more input formats.

```
import "std/time"
import "@tin/dates"

fn main() {
  match dates.parse("Nov 20, 2026") {           // also "20 Nov 2026", "20.11.2026", "2026-11-20"
    Ok(d) => {
      print(dates.short(d))                       // Fri 20 Nov 2026
      print(dates.isoWeek(d))                     // (2026, 47)
      print(dates.addBusinessDays(d, 1).format()) // 2026-11-23
    }
    Err(why) => print(why)
  }
  let then = time.parseInstant("2026-11-20T11:55:00Z").unwrap()
  print(dates.ago(then, time.current()))        // "… ago" / "in …"
}
```

"11/20/2026" is refused on purpose (day/month or month/day?). Pure: no capabilities.
