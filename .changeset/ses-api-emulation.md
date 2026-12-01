---
'@maildev/api': minor
'@maildev/smtp': minor
---

Accept Amazon SES `SendEmail` and `SendRawEmail` requests

Applications built against the Amazon SES SDKs can now point their endpoint at
MailDev instead of AWS. `POST /` (or `<basePath>/`) accepts the SES Query API
form-encoded `SendEmail` and `SendRawEmail` actions and answers with the XML the
SDKs expect.

Both actions feed `SMTPServer.receiveEmail()`, a new public entry point that
runs a message from any transport through the existing parse, attachment and
storage pipeline — so SES messages appear in the inbox and web UI exactly like
SMTP mail, fire the `new` event, and participate in auto-relay.

Other SES operations (configuration sets, templates, identity verification,
SES v2) are not implemented and return an SES `InvalidAction` error.
