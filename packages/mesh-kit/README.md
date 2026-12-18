# @tin/mesh-kit

Small helpers on top of `std/mesh`.

```
import "@tin/mesh-kit"

fn main() {
  let ids = mesh_kit.find("MacBook").or([])
  print(mesh_kit.askFirst(ids, "hello", 10s).or("nobody answered"))
}
```

`std/mesh` needs one install. For `tin run`:

```sh
npm i --prefix ~/.tin/mesh @diskette/dialtone@0.9.0
```

For the native `tin` and `tin build --native`, with a C compiler:

```sh
curl -fsSL https://tin.ad/cli/install-native.sh | sh
curl -fsSL https://tin.ad/cli/install-native.sh | sh -s zenoh
```

Can reach: `mesh`.
