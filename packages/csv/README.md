# @tin/csv

CSV beyond `std/csv`: rows as maps or JSON, numeric columns with line-numbered errors, filtering, and other
separators (TSV, `;`).

```
import "@tin/csv"

fn total(path: string): Result<float, string> {
  let text = readFile(path)?
  for r in csv.records(text)? { print(r["name"]) }
  print(csv.toJson(text)?.stringify())
  let spent = csv.numbers(text, "amount")?        // Err("line 7: 'n/a' in amount is not a number")
  var sum = 0.0
  for x in spent { sum = sum + x }
  Ok(sum)
}

fn main() {
  print(total("expenses.csv"))
}
```

Pure: no capabilities (read the file yourself).
