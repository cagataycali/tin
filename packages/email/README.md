# @tin/email

Email: build MIME messages (UTF-8 subjects as RFC 2047 encoded words, text plus optional HTML, base64 bodies), check
addresses, and send them over SMTP to a relay you run, or through the Resend API. Headers refuse line breaks, so a
subject or an address from a form cannot add a `Bcc:`.

```
import "@tin/email"

fn main() {
  let m = email.mail("Tin <bot@example.com>", ["ada@example.com"], "Your report ✓", "It is attached.").withHtml("<p>It is <b>attached</b>.</p>")
  print(email.smtp("127.0.0.1", 1025, "", "", m))     // e.g. Mailpit or a local Postfix relay
  print(email.resend(env("RESEND_API_KEY"), m))         // Ok(email id)
}
```

Reaches: clock, net.connect, net.fetch, random. SMTP is plain TCP with no STARTTLS, so use it with a local or private
relay. A message sent with `smtp` to a small test SMTP server was read back by Python's `email` parser: subject,
text and HTML parts were intact. Resend has not been called live (no key).
