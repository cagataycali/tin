# @tin/uuid

UUIDs: random v4 and time-ordered v7 (RFC 9562), with parsing and validation.

```
import "@tin/uuid"

fn main() {
  let id = uuid.v7()                // sorts by creation time
  print(uuid.valid(id))             // true
  print(uuid.v7Millis(id))          // Ok(<unix ms>)
}
```

Reaches: clock, random.
