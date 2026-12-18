# @tin/openapi

Generate a Tin client from an OpenAPI 3 spec (JSON; convert YAML specs with `@tin/yaml`). Each operation becomes
`fn <operationId>(c: Client, <path params>, <query params>, [body: Json]): Result<Json, string>`:
- path parameters are substituted and URL-encoded, query parameters are added unless they are `""`,
  and a request body is sent as JSON;
- parameter types follow the schema: integer → `int`, number → `float`, boolean → `bool`, anything else → `string`;
- any non-2xx status is an `Err` carrying the status and the body.

The generated file needs only `net.fetch` and std/url. Generated from the live Swagger Petstore 3 spec, the 19
operations type-check, and `findPetsByStatus(c, "available")` returned real data.

```
import "@tin/openapi"

fn main() {
  match openapi.generate(parseJson(readFile("petstore.json").unwrap()).unwrap()) {
    Ok(src) => print(writeFile("petstore.tin", src))   // then: import "./petstore.tin"
    Err(why) => print(why)
  }
}
```

Generating is pure: no capabilities. Not handled yet: response types (results are `Json`), form and multipart
bodies, header and cookie parameters, auth schemes (pass headers to `client`), Swagger 2.0.
