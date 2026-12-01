import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { APIServer, createAPIServer } from '../server.js'
import { MemoryStorage, type Email } from '@maildev/core'
import { SMTPServer } from '@maildev/smtp'

describe('SES API emulation', () => {
  let api: APIServer
  let storage: MemoryStorage
  let smtp: SMTPServer
  let mailDir: string

  beforeEach(async () => {
    mailDir = await mkdtemp(join(tmpdir(), 'maildev-ses-'))
    storage = new MemoryStorage()
    await storage.initialize()

    smtp = new SMTPServer({ storage, mailDir, port: 0, host: '127.0.0.1' })
    await smtp.start()

    api = createAPIServer({ storage, smtp, port: 0 })
    await api.start()
  })

  afterEach(async () => {
    await api.stop()
    await smtp.stop()
    await storage.close()
    await rm(mailDir, { recursive: true, force: true })
  })

  /** POST a form-encoded SES request to the endpoint root */
  function send(params: Record<string, string>) {
    return api.server.inject({
      method: 'POST',
      url: '/',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams(params).toString(),
    })
  }

  /** All stored emails, oldest first */
  async function storedEmails(): Promise<Email[]> {
    return storage.getAll()
  }

  describe('SendEmail', () => {
    it('stores a text message and returns the SES XML response', async () => {
      const response = await send({
        Action: 'SendEmail',
        Version: '2010-12-01',
        Source: 'Sender <sender@example.com>',
        'Destination.ToAddresses.member.1': 'to@example.com',
        'Message.Subject.Data': 'Hello from SES',
        'Message.Body.Text.Data': 'Plain text body',
      })

      expect(response.statusCode).toBe(200)
      expect(response.headers['content-type']).toContain('text/xml')
      expect(response.body).toContain('<SendEmailResponse')
      expect(response.body).toMatch(/<MessageId>[^<]+<\/MessageId>/)
      expect(response.headers['x-amzn-requestid']).toBeTruthy()

      const emails = await storedEmails()
      expect(emails).toHaveLength(1)

      const email = emails[0]!
      expect(email.subject).toBe('Hello from SES')
      expect(email.from?.[0]?.address).toBe('sender@example.com')
      expect(email.to?.[0]?.address).toBe('to@example.com')
      expect(email.text?.trim()).toBe('Plain text body')
      expect(email.envelope.from.address).toBe('sender@example.com')
      expect(email.envelope.to[0]?.address).toBe('to@example.com')
    })

    it('composes multipart/alternative when both bodies are given', async () => {
      const response = await send({
        Action: 'SendEmail',
        Source: 'sender@example.com',
        'Destination.ToAddresses.member.1': 'to@example.com',
        'Destination.CcAddresses.member.1': 'cc@example.com',
        'Message.Subject.Data': 'Both bodies',
        'Message.Body.Text.Data': 'text version',
        'Message.Body.Html.Data': '<p>html version</p>',
      })

      expect(response.statusCode).toBe(200)

      const email = (await storedEmails())[0]!
      expect(email.text?.trim()).toBe('text version')
      expect(email.html).toContain('html version')
      expect(email.cc?.[0]?.address).toBe('cc@example.com')
    })

    it('records envelope-only recipients as BCC', async () => {
      const response = await send({
        Action: 'SendEmail',
        Source: 'sender@example.com',
        'Destination.ToAddresses.member.1': 'to@example.com',
        'Destination.BccAddresses.member.1': 'secret@example.com',
        'Message.Subject.Data': 'Hidden recipient',
        'Message.Body.Text.Data': 'body',
      })

      expect(response.statusCode).toBe(200)

      const email = (await storedEmails())[0]!
      expect(email.envelope.to.map((address) => address.address)).toContain('secret@example.com')
      expect(email.calculatedBcc?.map((address) => address.address)).toContain('secret@example.com')
    })

    it('rejects requests without a sender', async () => {
      const response = await send({
        Action: 'SendEmail',
        'Destination.ToAddresses.member.1': 'to@example.com',
        'Message.Subject.Data': 'No sender',
        'Message.Body.Text.Data': 'body',
      })

      expect(response.statusCode).toBe(400)
      expect(response.body).toContain('<Code>InvalidParameterValue</Code>')
      expect(await storedEmails()).toHaveLength(0)
    })

    it('rejects requests without recipients', async () => {
      const response = await send({
        Action: 'SendEmail',
        Source: 'sender@example.com',
        'Message.Subject.Data': 'No recipient',
        'Message.Body.Text.Data': 'body',
      })

      expect(response.statusCode).toBe(400)
      expect(response.body).toContain('<Code>InvalidParameterValue</Code>')
    })

    it('rejects requests without a body', async () => {
      const response = await send({
        Action: 'SendEmail',
        Source: 'sender@example.com',
        'Destination.ToAddresses.member.1': 'to@example.com',
        'Message.Subject.Data': 'No body',
      })

      expect(response.statusCode).toBe(400)
      expect(response.body).toContain('<Code>InvalidParameterValue</Code>')
    })

    it('keeps non-ASCII subjects intact', async () => {
      const response = await send({
        Action: 'SendEmail',
        Source: 'sender@example.com',
        'Destination.ToAddresses.member.1': 'to@example.com',
        'Message.Subject.Data': 'Héllo wörld ✓',
        'Message.Body.Text.Data': 'body',
      })

      expect(response.statusCode).toBe(200)
      expect((await storedEmails())[0]!.subject).toBe('Héllo wörld ✓')
    })
  })

  describe('SendRawEmail', () => {
    const rawMessage = [
      'From: raw@example.com',
      'To: to@example.com',
      'Subject: Raw message',
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=UTF-8',
      '',
      'Raw body',
      '',
    ].join('\r\n')

    it('stores a base64 raw message', async () => {
      const response = await send({
        Action: 'SendRawEmail',
        Source: 'raw@example.com',
        'Destinations.member.1': 'to@example.com',
        'RawMessage.Data': Buffer.from(rawMessage).toString('base64'),
      })

      expect(response.statusCode).toBe(200)
      expect(response.body).toContain('<SendRawEmailResponse')

      const emails = await storedEmails()
      expect(emails).toHaveLength(1)
      expect(emails[0]!.subject).toBe('Raw message')
      expect(emails[0]!.text?.trim()).toBe('Raw body')
      expect(emails[0]!.from?.[0]?.address).toBe('raw@example.com')
    })

    it('falls back to the message headers for sender and recipients', async () => {
      const response = await send({
        Action: 'SendRawEmail',
        'RawMessage.Data': Buffer.from(rawMessage).toString('base64'),
      })

      expect(response.statusCode).toBe(200)

      const email = (await storedEmails())[0]!
      expect(email.envelope.from.address).toBe('raw@example.com')
      expect(email.envelope.to[0]?.address).toBe('to@example.com')
    })

    it('rejects a message with no recipients anywhere', async () => {
      const orphan = ['From: raw@example.com', 'Subject: No recipients', '', 'body', ''].join(
        '\r\n'
      )

      const response = await send({
        Action: 'SendRawEmail',
        'RawMessage.Data': Buffer.from(orphan).toString('base64'),
      })

      expect(response.statusCode).toBe(400)
      expect(response.body).toContain('<Code>InvalidParameterValue</Code>')
    })

    it('rejects data that is not base64', async () => {
      const response = await send({
        Action: 'SendRawEmail',
        'Destinations.member.1': 'to@example.com',
        'RawMessage.Data': 'not base64!!',
      })

      expect(response.statusCode).toBe(400)
      expect(response.body).toContain('<Code>InvalidParameterValue</Code>')
    })

    it('preserves the raw message byte for byte in the stored .eml', async () => {
      await send({
        Action: 'SendRawEmail',
        'Destinations.member.1': 'to@example.com',
        'RawMessage.Data': Buffer.from(rawMessage).toString('base64'),
      })

      const email = (await storedEmails())[0]!

      // smtp.getRawEmail streams the .eml written by the shared pipeline
      const chunks: Buffer[] = []
      for await (const chunk of await smtp.getRawEmail(email.id)) {
        chunks.push(Buffer.from(chunk as Buffer))
      }

      expect(Buffer.concat(chunks).toString()).toBe(rawMessage)
    })
  })

  describe('protocol handling', () => {
    it('reports unsupported actions as an SES error', async () => {
      const response = await send({
        Action: 'CreateConfigurationSet',
        ConfigurationSetName: 'test',
      })

      expect(response.statusCode).toBe(400)
      expect(response.body).toContain('<Code>InvalidAction</Code>')
      expect(response.body).toContain('<ErrorResponse')
    })

    it('reports a missing action as an SES error', async () => {
      const response = await send({ Version: '2010-12-01' })

      expect(response.statusCode).toBe(400)
      expect(response.body).toContain('<Code>InvalidAction</Code>')
    })

    it('answers with an SES error when the API runs without an SMTP server', async () => {
      const storageOnly = new MemoryStorage()
      await storageOnly.initialize()
      const noSMTP = createAPIServer({ storage: storageOnly, port: 0 })
      await noSMTP.start()

      try {
        const response = await noSMTP.server.inject({
          method: 'POST',
          url: '/',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          payload: new URLSearchParams({
            Action: 'SendEmail',
            Source: 'sender@example.com',
            'Destination.ToAddresses.member.1': 'to@example.com',
            'Message.Subject.Data': 'No SMTP',
            'Message.Body.Text.Data': 'body',
          }).toString(),
        })

        expect(response.statusCode).toBe(503)
        expect(response.body).toContain('<Code>ServiceUnavailable</Code>')
      } finally {
        await noSMTP.stop()
        await storageOnly.close()
      }
    })

    it('is served under the configured base path', async () => {
      const based = createAPIServer({ storage, smtp, port: 0, basePath: '/maildev' })
      await based.start()

      try {
        const response = await based.server.inject({
          method: 'POST',
          url: '/maildev/',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          payload: new URLSearchParams({
            Action: 'SendEmail',
            Source: 'sender@example.com',
            'Destination.ToAddresses.member.1': 'to@example.com',
            'Message.Subject.Data': 'Base path',
            'Message.Body.Text.Data': 'body',
          }).toString(),
        })

        expect(response.statusCode).toBe(200)
        expect(response.body).toContain('<SendEmailResponse')
      } finally {
        await based.stop()
      }
    })
  })
})
