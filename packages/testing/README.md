# @tin/testing

Helpers for `test "…" { }` blocks, beyond `assert`, `assertEq` and `assertSnapshot`. Failures say what was expected
and what came instead (e.g. `expected 2.0 ± 0.1, got 1.0 (off by 1.0)`, `1 of 2 cases failed: case 0: f(1) = 2, expected 3`).

```
import "@tin/testing"

fn double(n: int): int => n * 2

fn main() {
  print(double(21))
}

test "doubling" {
  testing.assertCases([(1, 2), (5, 10)], double)
  testing.assertNear(0.1 + 0.2, 0.3, 1e-9)
  testing.assertContains("hello world", "lo w")
  let n = testing.expectSome(parseInt("42"))
  testing.assertAll([2, 4], (x) => x % 2 == 0)
}
```

`expectOk`, `expectErr` and `assertErrContains` work on `Result<T, string>`. For time, use the built-in `fakeClock`
and `advanceClock`. Pure: no capabilities.
