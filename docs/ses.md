# Amazon SES API

MailDev accepts mail over SMTP, but applications built against the Amazon SES
SDKs send over HTTPS. MailDev emulates the two SES send actions, so those
applications can point at MailDev instead of AWS while developing.

Supported actions:

| Action         | Purpose                                              |
| -------------- | ---------------------------------------------------- |
| `SendEmail`    | Send a structured message (subject + text/HTML body) |
| `SendRawEmail` | Send a pre-built RFC 822 message (base64)            |

Everything else — configuration sets, templates, identity verification,
receiving — is not implemented and returns an SES `InvalidAction` error.

Messages go through the same parse, attachment and storage path as mail
received over SMTP, so they appear in the inbox and web UI like any other
email. The `MessageId` in the response is the MailDev email ID.

## Pointing an SDK at MailDev

Use MailDev's web port as the endpoint. Credentials are ignored, but the SDKs
still require some, so any placeholder works.

### Node.js (`@aws-sdk/client-ses`)

```js
import { SESClient, SendEmailCommand } from '@aws-sdk/client-ses'

const ses = new SESClient({
  endpoint: 'http://localhost:1080',
  region: 'us-east-1',
  credentials: { accessKeyId: 'maildev', secretAccessKey: 'maildev' },
})

await ses.send(
  new SendEmailCommand({
    Source: 'sender@example.com',
    Destination: { ToAddresses: ['to@example.com'] },
    Message: {
      Subject: { Data: 'Hello from SES' },
      Body: { Text: { Data: 'This lands in MailDev' } },
    },
  })
)
```

### Raw messages

```js
import { SendRawEmailCommand } from '@aws-sdk/client-ses'

await ses.send(
  new SendRawEmailCommand({
    Destinations: ['to@example.com'],
    RawMessage: { Data: Buffer.from(rawMimeMessage) },
  })
)
```

The AWS SDKs post to the endpoint root, so the route lives at `/` (or
`<basePath>/` when MailDev runs under a base path). It is not under `/api`.

### AWS CLI

`aws ses` (SES v1) works as-is. `--no-sign-request` avoids needing credentials
at all, since MailDev ignores authentication:

```bash
aws ses send-email \
  --region us-east-1 \
  --endpoint-url http://localhost:1080 \
  --no-sign-request \
  --from 'Sender <sender@example.com>' \
  --destination '{"ToAddresses":["to@example.com"],"CcAddresses":["cc@example.com"],"BccAddresses":["bcc@example.com"]}' \
  --message '{"Subject":{"Data":"Hello from aws-cli"},"Body":{"Text":{"Data":"Text body"},"Html":{"Data":"<p>HTML body</p>"}}}'
```

Expected output:

```json
{
  "MessageId": "po5rfusp"
}
```

For a raw message, base64 it into the JSON the CLI expects and send it:

```bash
python3 -c 'import base64,json,sys;print(json.dumps({"Data": base64.b64encode(open(sys.argv[1],"rb").read()).decode()}))' \
  message.eml > raw-message.json

aws ses send-raw-email \
  --region us-east-1 \
  --endpoint-url http://localhost:1080 \
  --no-sign-request \
  --destinations to@example.com \
  --raw-message file://raw-message.json
```

`file://` is resolved relative to the current directory; on Windows use
`file://C:\path\to\raw-message.json`. If you prefer real-looking credentials,
set `AWS_ACCESS_KEY_ID=maildev` and `AWS_SECRET_ACCESS_KEY=maildev` instead of
passing `--no-sign-request`.

Check the inbox afterwards:

```bash
curl -s 'http://localhost:1080/api/email/summary?limit=5' \
  | jq '.items[] | {subject, from: .from[0].address}'
```

Or open <http://localhost:1080>.

`aws sesv2` uses the SES v2 REST API (`/v2/email/outbound-emails`), which
MailDev does not implement yet — its requests fail with a 404. Use `aws ses`
and the SDKs listed above.

## Parameters

The subset of SES request parameters that MailDev reads:

`SendEmail`

- `Source` (required) — `address@example.com` or `Name <address@example.com>`
- `Destination.ToAddresses.member.N`, `Destination.CcAddresses.member.N`,
  `Destination.BccAddresses.member.N` (at least one recipient total)
- `Message.Subject.Data` (required)
- `Message.Body.Text.Data` and/or `Message.Body.Html.Data` (at least one)
- `ReplyToAddresses.member.N`, `ReturnPath` (optional)

`SendRawEmail`

- `RawMessage.Data` (required) — base64 encoded RFC 822 message
- `Destinations.member.N` (optional; falls back to the message's `To`, `Cc`
  and `Bcc` headers)
- `Source` (optional; falls back to the message's `From` header)

When both a text and an HTML body are provided, `SendEmail` composes a
`multipart/alternative` message. `SendRawEmail` stores the message byte for
byte, so the `.eml` matches exactly what the application sent.

## Errors

Failures return the SES XML `<ErrorResponse>` with a 4xx/5xx status, for
example `<Code>InvalidParameterValue</Code>` for a missing sender or
recipient. When MailDev runs in storage-only mode (no SMTP server), the
endpoint answers `503` with `<Code>ServiceUnavailable</Code>`.

## Not supported

- SES v2 (`@aws-sdk/client-sesv2`, `/v2/email/outbound-emails`)
- Configuration sets
- Templates
- Identity / DKIM / address verification
- Receiving mail through SES
