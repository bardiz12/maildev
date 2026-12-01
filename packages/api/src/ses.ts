/**
 * @maildev/api - Amazon SES emulation
 *
 * MailDev's inbox is normally filled over SMTP. Applications built against the
 * Amazon SES SDK send over HTTPS instead, so this module implements the small
 * slice of the SES Query API needed to point such an application at MailDev:
 * `SendEmail` and `SendRawEmail`.
 *
 * Both actions hand the message to `SMTPServer.receiveEmail()`, which runs it
 * through the same parse, attachment and storage path as SMTP mail — so SES
 * messages appear in the web UI, fire the `new` event, and can be relayed like
 * anything else.
 *
 * Requests are form-encoded against the server root, which is where the AWS
 * SDKs post when they are given MailDev as their endpoint. Responses are the
 * XML documents the SDKs expect.
 */

import type { FastifyError, FastifyInstance, FastifyReply } from 'fastify'
import { randomUUID } from 'node:crypto'
import { Readable } from 'node:stream'
import { parseEmailBuffer, type SMTPServer } from '@maildev/smtp'

/** XML namespace used by the SES Query API responses */
const SES_NAMESPACE = 'http://ses.amazonaws.com/doc/2010-12-01/'

/**
 * Upper bound on a request body
 *
 * `SendRawEmail` carries the message base64-encoded, which adds a third on top
 * of the raw size, so this has to be generous compared with a typical message.
 */
const DEFAULT_BODY_LIMIT = 50 * 1024 * 1024

export interface SESRoutesOptions {
  /** Base path the API is mounted under, e.g. '' or '/maildev' */
  basePath: string
  /** The SMTP server that receives the parsed messages */
  getSMTPServer: () => SMTPServer | undefined
  /** Maximum accepted request size in bytes */
  bodyLimit?: number
}

/**
 * A request-level failure that maps onto an SES error response
 */
class SESRequestError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly statusCode = 400
  ) {
    super(message)
    this.name = 'SESRequestError'
  }
}

/**
 * Register the SES Query API endpoint
 *
 * Encapsulated in its own Fastify context so the form content-type parser and
 * XML errors stay scoped to these routes.
 */
export function registerSESRoutes(app: FastifyInstance, options: SESRoutesOptions): void {
  app.register(async (instance) => {
    instance.addContentTypeParser(
      'application/x-www-form-urlencoded',
      { parseAs: 'string' },
      (_request, body, done) => {
        done(null, body)
      }
    )

    // Body-too-large and other Fastify-level failures happen before the route
    // handler, but SDK clients still expect XML rather than a JSON blob.
    instance.setErrorHandler((error: FastifyError, _request, reply) => {
      const requestId = randomUUID()
      setSESHeaders(reply, requestId)
      reply.type('text/xml; charset=utf-8')

      const statusCode = error.statusCode ?? 500
      const code = statusCode === 413 ? 'InvalidParameterValue' : 'InternalFailure'
      return reply.status(statusCode).send(errorResponse(code, error.message, requestId))
    })

    instance.post(
      `${options.basePath}/`,
      { bodyLimit: options.bodyLimit ?? DEFAULT_BODY_LIMIT },
      async (request, reply) => {
        const requestId = randomUUID()
        setSESHeaders(reply, requestId)
        reply.type('text/xml; charset=utf-8')

        const body = typeof request.body === 'string' ? request.body : ''
        const params = new URLSearchParams(body)
        const action = params.get('Action')

        try {
          const smtp = options.getSMTPServer()
          if (!smtp) {
            throw new SESRequestError(
              'ServiceUnavailable',
              'MailDev was started without an SMTP server, so SES messages cannot be stored',
              503
            )
          }

          switch (action) {
            case 'SendEmail': {
              const messageId = await handleSendEmail(smtp, params)
              return reply.send(successResponse(action, messageId, requestId))
            }
            case 'SendRawEmail': {
              const messageId = await handleSendRawEmail(smtp, params)
              return reply.send(successResponse(action, messageId, requestId))
            }
            default: {
              throw new SESRequestError(
                'InvalidAction',
                action
                  ? `The action ${action} is not supported by MailDev`
                  : 'Missing required parameter: Action'
              )
            }
          }
        } catch (error) {
          const sesError =
            error instanceof SESRequestError
              ? error
              : new SESRequestError(
                  'InternalFailure',
                  error instanceof Error ? error.message : 'Unknown error',
                  500
                )

          request.log.error(error)
          return reply
            .status(sesError.statusCode)
            .send(errorResponse(sesError.code, sesError.message, requestId))
        }
      }
    )
  })
}

/**
 * Handle `SendEmail`: compose a MIME message from the structured parameters
 */
async function handleSendEmail(smtp: SMTPServer, params: URLSearchParams): Promise<string> {
  const source = required(params, 'Source')
  const subject = required(params, 'Message.Subject.Data')
  const text = params.get('Message.Body.Text.Data') ?? undefined
  const html = params.get('Message.Body.Html.Data') ?? undefined

  if (text === undefined && html === undefined) {
    throw new SESRequestError(
      'InvalidParameterValue',
      'Message.Body must contain Text.Data or Html.Data'
    )
  }

  const to = members(params, 'Destination.ToAddresses')
  const cc = members(params, 'Destination.CcAddresses')
  const bcc = members(params, 'Destination.BccAddresses')
  const recipients = [...to, ...cc, ...bcc]

  if (recipients.length === 0) {
    throw new SESRequestError(
      'InvalidParameterValue',
      'Destination must contain at least one recipient'
    )
  }

  const replyTo = members(params, 'ReplyToAddresses')
  const returnPath = params.get('ReturnPath') || source
  const message = composeMessage({ source, to, cc, replyTo, subject, text, html })

  return smtp.receiveEmail(Readable.from([Buffer.from(message, 'utf8')]), {
    from: envelopeAddress(returnPath),
    to: recipients.map(envelopeAddress),
    host: 'ses',
    remoteAddress: 'ses',
  })
}

/**
 * Handle `SendRawEmail`: forward the base64 message exactly as submitted
 */
async function handleSendRawEmail(smtp: SMTPServer, params: URLSearchParams): Promise<string> {
  const encoded = required(params, 'RawMessage.Data').replace(/\s+/g, '')

  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) {
    throw new SESRequestError('InvalidParameterValue', 'RawMessage.Data must be base64 encoded')
  }

  const raw = Buffer.from(encoded, 'base64')
  if (raw.length === 0) {
    throw new SESRequestError('InvalidParameterValue', 'RawMessage.Data is empty')
  }

  let from = params.get('Source') || params.get('ReturnPath') || ''
  let recipients = [
    ...members(params, 'Destinations'),
    ...members(params, 'Destination.ToAddresses'),
    ...members(params, 'Destination.CcAddresses'),
    ...members(params, 'Destination.BccAddresses'),
  ]

  // The SES API allows omitting Source and the destination lists for raw
  // messages, in which case the recipients come from the headers. Parsing the
  // message a second time here is wasteful but keeps that case working, and
  // only happens when the request itself didn't say where the mail goes.
  if (!from || recipients.length === 0) {
    const parsed = await parseEmailBuffer(raw)
    from ||= parsed.from?.[0]?.address ?? ''
    if (recipients.length === 0) {
      recipients = [...(parsed.to ?? []), ...(parsed.cc ?? []), ...(parsed.bcc ?? [])].map(
        (address) => address.address
      )
    }
  }

  if (recipients.length === 0) {
    throw new SESRequestError(
      'InvalidParameterValue',
      'SendRawEmail requires Destinations or a message with To, Cc or Bcc headers'
    )
  }

  return smtp.receiveEmail(Readable.from([raw]), {
    from: from ? envelopeAddress(from) : null,
    to: recipients.map(envelopeAddress),
    host: 'ses',
    remoteAddress: 'ses',
  })
}

interface ComposeMessageInput {
  source: string
  to: string[]
  cc: string[]
  replyTo: string[]
  subject: string
  text?: string | undefined
  html?: string | undefined
}

/**
 * Compose a MIME message from `SendEmail` parameters
 *
 * Bodies are base64 encoded so any content survives the trip, and a text+HTML
 * pair becomes `multipart/alternative` the way SES would deliver it.
 */
function composeMessage(input: ComposeMessageInput): string {
  const headers = [
    `From: ${header('From', input.source)}`,
    ...(input.to.length > 0
      ? [`To: ${input.to.map((value) => header('To', value)).join(', ')}`]
      : []),
    ...(input.cc.length > 0
      ? [`Cc: ${input.cc.map((value) => header('Cc', value)).join(', ')}`]
      : []),
    ...(input.replyTo.length > 0
      ? [`Reply-To: ${input.replyTo.map((value) => header('Reply-To', value)).join(', ')}`]
      : []),
    `Subject: ${encodeSubject(input.subject)}`,
    `Date: ${new Date().toUTCString().replace('GMT', '+0000')}`,
    `Message-ID: <${randomUUID()}@maildev>`,
    'MIME-Version: 1.0',
  ]

  if (input.text !== undefined && input.html !== undefined) {
    const boundary = `maildev-${randomUUID()}`
    return [
      ...headers,
      `Content-Type: multipart/alternative; boundary="${boundary}"`,
      '',
      `--${boundary}`,
      'Content-Type: text/plain; charset=UTF-8',
      'Content-Transfer-Encoding: base64',
      '',
      base64Body(input.text),
      `--${boundary}`,
      'Content-Type: text/html; charset=UTF-8',
      'Content-Transfer-Encoding: base64',
      '',
      base64Body(input.html),
      `--${boundary}--`,
      '',
    ].join('\r\n')
  }

  return [
    ...headers,
    `Content-Type: ${input.html !== undefined ? 'text/html' : 'text/plain'}; charset=UTF-8`,
    'Content-Transfer-Encoding: base64',
    '',
    base64Body(input.html ?? input.text ?? ''),
    '',
  ].join('\r\n')
}

/**
 * Read a value that must be present
 */
function required(params: URLSearchParams, name: string): string {
  const value = params.get(name)
  if (value === null || value === '') {
    throw new SESRequestError('InvalidParameterValue', `Missing required parameter: ${name}`)
  }
  return value
}

/**
 * Read a `prefix.member.N` list, in order
 */
function members(params: URLSearchParams, prefix: string): string[] {
  const values: string[] = []

  for (let index = 1; ; index += 1) {
    const value = params.get(`${prefix}.member.${index}`)
    if (value === null) {
      break
    }
    values.push(value)
  }

  return values
}

/**
 * Reduce `Name <address@example.com>` to the bare address an envelope needs
 */
function envelopeAddress(value: string): string {
  const address = (/<([^>]+)>/.exec(value)?.[1] ?? value).trim()

  if (!address.includes('@')) {
    throw new SESRequestError('InvalidParameterValue', `Invalid email address: ${value}`)
  }

  return address
}

/**
 * Reject header values carrying line breaks, which would let a caller inject
 * extra headers into the composed message.
 */
function header(name: string, value: string): string {
  if (/[\r\n]/.test(value)) {
    throw new SESRequestError('InvalidParameterValue', `${name} must not contain line breaks`)
  }
  return value
}

/**
 * RFC 2047 encode a header value when it is not plain ASCII
 */
function encodeSubject(value: string): string {
  if (/^[\x20-\x7E]*$/.test(value)) {
    return value
  }
  return `=?UTF-8?B?${Buffer.from(value, 'utf8').toString('base64')}?=`
}

/**
 * Base64 a body with CRLF line breaks, as MIME requires
 */
function base64Body(value: string): string {
  return Buffer.from(value, 'utf8')
    .toString('base64')
    .replace(/(.{76})/g, '$1\r\n')
}

/**
 * Set the request ID headers the AWS SDKs read
 */
function setSESHeaders(reply: FastifyReply, requestId: string): void {
  reply.header('x-amzn-RequestId', requestId)
  reply.header('x-amz-request-id', requestId)
}

/**
 * Successful `<Action>Response` document
 */
function successResponse(action: string, messageId: string, requestId: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<${action}Response xmlns="${SES_NAMESPACE}">
  <${action}Result>
    <MessageId>${escapeXml(messageId)}</MessageId>
  </${action}Result>
  <ResponseMetadata>
    <RequestId>${escapeXml(requestId)}</RequestId>
  </ResponseMetadata>
</${action}Response>`
}

/**
 * `<ErrorResponse>` document
 */
function errorResponse(code: string, message: string, requestId: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<ErrorResponse xmlns="${SES_NAMESPACE}">
  <Error>
    <Type>Sender</Type>
    <Code>${escapeXml(code)}</Code>
    <Message>${escapeXml(message)}</Message>
  </Error>
  <RequestId>${escapeXml(requestId)}</RequestId>
</ErrorResponse>`
}

/**
 * Escape the characters that are not legal in XML text
 */
function escapeXml(value: string): string {
  const entities: Record<string, string> = {
    '<': '&lt;',
    '>': '&gt;',
    '&': '&amp;',
    "'": '&apos;',
    '"': '&quot;',
  }

  return value.replace(/[<>&'"]/g, (character) => entities[character] ?? character)
}
