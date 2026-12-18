# @tin/control

Control loops for robots: PID with output limits and anti-windup, low-pass, moving average and Kalman filters, a rate limit.

```
import "@tin/control"

fn main() {
  var c = control.pid(2.0, 0.5, 0.05, -1.0, 1.0)
  var angle = 0.0
  for _ in 0..5 {
    let speed = c.step(1.0, angle, 0.1)
    angle += speed * 0.1
    print("{angle:.3}")
  }
}
```

Reaches: nothing (pure). Tested on simulated values only: no hardware was driven. Choose gains and limits for your robot.
