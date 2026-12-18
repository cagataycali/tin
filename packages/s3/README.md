# @tin/s3

S3 and S3-compatible object storage (Cloudflare R2, MinIO, …) with AWS Signature Version 4: put, get, delete, list,
and presigned URLs. The signer reproduces both worked examples in the AWS documentation (header auth and presigned
URL), which the tests check.

```
import "@tin/s3"

fn main() {
  let b = s3.aws("my-bucket", "eu-west-1", env("AWS_ACCESS_KEY_ID"), env("AWS_SECRET_ACCESS_KEY"))
  // R2: s3.compatible("https://<account>.r2.cloudflarestorage.com", "my-bucket", "auto", key, secret)
  print(b.put("notes/hello.txt", "hi from Tin".bytes(), "text/plain"))
  print(b.get("notes/hello.txt").map((o) => o.map((x) => x.textLossy())))
  print(b.list("notes/"))
  print(b.presign("GET", "notes/hello.txt", 1h))   // share for an hour
}
```

Reaches: net.fetch, clock. Not yet run against a live bucket (no credentials or MinIO on the machine that wrote it).
No multipart upload, no session tokens (STS) yet.
