# @tin/jwt

JSON Web Tokens signed with HS256. `verify` accepts only HS256 (a token cannot switch itself to `none`),
compares signatures in constant time, and checks `exp` / `nbf` with 30 s leeway.

```
import "@tin/jwt"

fn main() {
  let t = jwt.sign(Obj([("sub", Str("ada")), ("exp", Num(unixMillis() / 1000.0 + 3600.0))]), env("JWT_SECRET"))
  match jwt.verify(t, env("JWT_SECRET")) {
    Ok(claims) => print(claims.field("sub"))
    Err(why) => print("rejected: {why}")
  }
}
```

Reaches: clock. Tested against jwt.io's HS256 example token.
