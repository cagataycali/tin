# @tin/stats

Mean, median, quantiles, variance, a summary, a least-squares line and a histogram.

```
import "@tin/stats"

fn main() {
  let ms = [12.0, 15.0, 11.0, 90.0, 13.0]
  print(stats.summary(ms))
  print(stats.fit([1.0, 2.0, 3.0], [2.0, 4.1, 5.9]))
}
```

Reaches: nothing (pure). quantile() uses linear interpolation (NumPy's default). Values must be finite: NaN is not handled. Not compared against NumPy.
