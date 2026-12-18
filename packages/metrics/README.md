# @tin/metrics

Counters, gauges and histograms in the Prometheus text format, for a /metrics route.

```
import "@tin/metrics"

fn main() {
  var m = metrics.registry()
  m.inc("requests_total", 1.0, [("path", "/")])
  m.observe("request_seconds", 0.042, metrics.seconds(), [])
  print(m.render())
}
```

Reaches: nothing (pure). The output follows the text exposition format; it has not been scraped by a real Prometheus.
