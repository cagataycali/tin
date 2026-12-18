# @tin/spatial

3D math for robots: vectors, quaternions, Euler angles, slerp and rigid transforms; atan2.

```
import "@tin/spatial"

fn main() {
  let base = spatial.transform(spatial.fromEuler(0.0, 0.0, 1.5707963267948966), spatial.vec(1.0, 0.0, 0.0))
  let tip = base.apply(spatial.vec(0.5, 0.0, 0.2))
  print("{tip.x:.3} {tip.y:.3} {tip.z:.3}")
}
```

Reaches: nothing (pure). Angles are radians as float (divide a Tin Angle by 1rad). Tested by identities and known values, not against another library.
