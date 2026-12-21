import 'reflect-metadata';
import { Logger, ServiceUnavailableException } from '@nestjs/common';
import * as nodemailer from 'nodemailer';
import {
  INVOICE_EMAIL_ERROR,
  InvoiceEmailRejectedException,
  InvoiceEmailUnconfirmedException,
  MailService,
  PasswordResetNotDelivered,
} from './mail.service';
import type { ConfigService } from '@nestjs/config';

jest.mock('nodemailer');

function makeConfig(values: Record<string, string | undefined>): ConfigService {
  return { get: (key: string) => values[key] } as unknown as ConfigService;
}

const samplePayload = {
  to: 'client@example.test',
  subject: 'Facture',
  body: 'Bonjour',
  pdfBuffer: Buffer.from('pdf'),
  attachmentName: 'facture-1.pdf',
};

const smtpConfig = {
  NODE_ENV: 'production',
  SMTP_HOST: 'smtp.example.test',
  SMTP_FROM: 'Facturation <facturation@example.test>',
};
const testRecipient = 'capture+demo@example.test';

describe('MailService', () => {
  afterEach(() => {
    jest.clearAllMocks();
    jest.restoreAllMocks();
  });

  it('ne redirige jamais un lien personnel vers la boîte de démonstration', async () => {
    const sendMail = jest.fn().mockResolvedValue({ accepted: [testRecipient] });
    (nodemailer.createTransport as jest.Mock).mockReturnValue({ sendMail });
    const svc = new MailService(makeConfig({
      ...smtpConfig, SMTP_DEPLOYMENT_MODE: 'demo', SMTP_TEST_RECIPIENT: testRecipient,
      WEB_ORIGIN: 'https://facturation.example.invalid',
    }));
    await expect(svc.sendPasswordReset('autre@example.invalid', 'jeton-fictif'))
      .rejects.toBeInstanceOf(PasswordResetNotDelivered);
    await expect(svc.sendInvitation('autre@example.invalid', 'invitation-fictive'))
      .rejects.toThrow('Destinataire non autorisé.');
    expect(sendMail).not.toHaveBeenCalled();
    await svc.sendPasswordReset(testRecipient, 'jeton-fictif');
    expect(sendMail).toHaveBeenCalledWith(expect.objectContaining({
      to: { name: '', address: testRecipient },
      text: expect.stringContaining('https://facturation.example.invalid/reinitialisation#jeton-fictif'),
    }));
  });

  it.each([
    ['EENVELOPE', 550, true],
    ['EMESSAGE', 451, true],
    ['ESOCKET', 550, false],
    ['ETIMEDOUT', undefined, false],
  ] as const)('classe la livraison du lien (%s, %s)', async (code, responseCode, certain) => {
    const sendMail = jest.fn().mockRejectedValue(Object.assign(new Error(), { code, responseCode }));
    (nodemailer.createTransport as jest.Mock).mockReturnValue({ sendMail });
    const svc = new MailService(makeConfig({
      ...smtpConfig, SMTP_DEPLOYMENT_MODE: 'production', WEB_ORIGIN: 'https://facturation.example.invalid',
    }));
    const attempt = svc.sendPasswordReset(testRecipient, 'jeton-fictif');
    if (certain) await expect(attempt).rejects.toBeInstanceOf(PasswordResetNotDelivered);
    else await expect(attempt).rejects.toThrow('Livraison de la réinitialisation non confirmée.');
  });

  it.each([undefined, 'demo', 'production'])(
    'garde SMTP désactivé sans SMTP_HOST (mode %s)',
    async (mode) => {
      const svc = new MailService(makeConfig({ SMTP_DEPLOYMENT_MODE: mode }));
      expect(() => svc.resolveRecipient(samplePayload.to)).toThrow(ServiceUnavailableException);
      expect(nodemailer.createTransport).not.toHaveBeenCalled();
      await expect(svc.sendInvoiceEmail(samplePayload)).rejects.toMatchObject({
        status: 503,
        message: expect.stringContaining("L'envoi de courriels n'est pas configuré"),
      });
    },
  );

  it('conserve le destinataire et la pièce jointe PDF en mode production', async () => {
    const recipients = ['transport@example.test'];
    const sendMail = jest.fn().mockResolvedValue({ accepted: recipients });
    (nodemailer.createTransport as jest.Mock).mockReturnValue({ sendMail });
    const svc = new MailService(
      makeConfig({
        ...smtpConfig,
        SMTP_DEPLOYMENT_MODE: 'production',
        SMTP_TEST_RECIPIENT: testRecipient,
      }),
    );

    expect(() => svc.resolveRecipient(samplePayload.to)).not.toThrow();
    await expect(svc.sendInvoiceEmail(samplePayload)).resolves.toEqual(recipients);

    expect(sendMail).toHaveBeenCalledTimes(1);
    const arg = sendMail.mock.calls[0][0];
    expect(arg.to).toBe(samplePayload.to);
    expect(arg.subject).toBe(samplePayload.subject);
    expect(arg.from).toBe(smtpConfig.SMTP_FROM);
    expect(arg).not.toHaveProperty('envelope');
    expect(arg.attachments[0].filename).toBe('facture-1.pdf');
    expect(arg.attachments[0].contentType).toBe('application/pdf');
  });

  it.each([undefined, '', 'demoo', 'Production'])(
    'refuse un mode SMTP absent ou inconnu (%s) même avec NODE_ENV=production',
    async (mode) => {
      const sendMail = jest.fn();
      (nodemailer.createTransport as jest.Mock).mockReturnValue({ sendMail });
      const svc = new MailService(makeConfig({ ...smtpConfig, SMTP_DEPLOYMENT_MODE: mode }));

      await expect(svc.sendInvoiceEmail(samplePayload)).rejects.toMatchObject({
        status: 503,
        message: expect.stringContaining('SMTP_DEPLOYMENT_MODE'),
      });
      expect(sendMail).not.toHaveBeenCalled();
    },
  );

  it.each([
    undefined,
    '',
    '   ',
    'invalide@example',
    'a..b@example.test',
    'capture@example.test, autre@example.test',
    'capture@example.test; autre@example.test',
    'Test <capture@example.test>',
    'Groupe: capture@example.test;',
    '"capture, autre"@example.test',
    'capture@example.test\r\nBcc: autre@example.test',
    'capture@example.test\n',
  ])('refuse une destination de test absente ou invalide (%j)', async (recipient) => {
    const sendMail = jest.fn();
    (nodemailer.createTransport as jest.Mock).mockReturnValue({ sendMail });
    const svc = new MailService(
      makeConfig({ ...smtpConfig, SMTP_DEPLOYMENT_MODE: 'demo', SMTP_TEST_RECIPIENT: recipient }),
    );

    await expect(svc.sendInvoiceEmail(samplePayload)).rejects.toMatchObject({
      status: 503,
      message: expect.stringContaining('SMTP_TEST_RECIPIENT'),
    });
    expect(sendMail).not.toHaveBeenCalled();
  });

  it('limite les en-têtes et l’enveloppe capturés à une destination de test', async () => {
    const actualNodemailer = jest.requireActual<typeof nodemailer>('nodemailer');
    const capture = jest.fn();
    const transport = actualNodemailer.createTransport<{ accepted: string[] }>({
      name: 'capture',
      version: '1.0.0',
      send(mail, callback) {
        const envelope = mail.message.getEnvelope();
        const addresses = mail.message.getAddresses();
        void mail.message.build().then(
          (message) => {
            capture(envelope, addresses, message.toString());
            callback(null, { accepted: envelope.to });
          },
          (error: Error) => callback(error, { accepted: [] }),
        );
      },
    });
    (nodemailer.createTransport as jest.Mock).mockReturnValue(transport);
    const svc = new MailService(
      makeConfig({
        ...smtpConfig,
        SMTP_DEPLOYMENT_MODE: 'demo',
        SMTP_TEST_RECIPIENT: testRecipient,
      }),
    );

    const requestedMail = {
      ...samplePayload,
      to: 'client@example.test, autre@example.test',
      cc: 'copie@example.test',
      bcc: 'copie-cachee@example.test',
      envelope: { to: ['enveloppe@example.test'] },
    };
    await expect(svc.sendInvoiceEmail(requestedMail)).resolves.toEqual([testRecipient]);

    expect(capture).toHaveBeenCalledTimes(1);
    const [envelope, addresses, message] = capture.mock.calls[0];
    expect(envelope).toEqual({ from: 'facturation@example.test', to: [testRecipient] });
    expect(addresses.to).toHaveLength(1);
    expect(addresses.to[0]).toMatchObject({ address: testRecipient });
    expect(addresses).not.toHaveProperty('cc');
    expect(addresses).not.toHaveProperty('bcc');
    expect(message).toContain(`\r\nTo: ${testRecipient}\r\n`);
    expect(message).not.toMatch(/\r\n(?:Cc|Bcc):/i);
    for (const address of [
      ...requestedMail.to.split(', '),
      requestedMail.cc,
      requestedMail.bcc,
      ...requestedMail.envelope.to,
    ]) {
      expect(message).not.toContain(address);
    }
  });

  it.each([
    {
      code: 'EENVELOPE',
      command: 'RCPT TO',
      responseCode: 450,
      expected: InvoiceEmailRejectedException,
    },
    {
      code: 'EMESSAGE',
      command: 'DATA',
      responseCode: 550,
      expected: InvoiceEmailRejectedException,
    },
    { code: 'ETIMEDOUT', command: 'DATA', expected: InvoiceEmailUnconfirmedException },
    {
      code: 'ECONNECTION',
      command: 'CONN',
      responseCode: 451,
      expected: InvoiceEmailUnconfirmedException,
    },
  ])(
    'distingue le refus SMTP confirmé ($code, $responseCode)',
    async ({ expected, ...details }) => {
      const sendMail = jest
        .fn()
        .mockRejectedValue(Object.assign(new Error('Réponse SMTP fictive'), details));
      (nodemailer.createTransport as jest.Mock).mockReturnValue({ sendMail });
      const svc = new MailService(
        makeConfig({ ...smtpConfig, SMTP_DEPLOYMENT_MODE: 'production' }),
      );
      await expect(svc.sendInvoiceEmail(samplePayload)).rejects.toBeInstanceOf(expected);
    },
  );

  it('convertit une erreur SMTP en 503 (sans fuite du détail)', async () => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const sendMail = jest.fn().mockRejectedValue(new Error('identifiant fictif confidentiel'));
    (nodemailer.createTransport as jest.Mock).mockReturnValue({ sendMail });
    const svc = new MailService(makeConfig({ ...smtpConfig, SMTP_DEPLOYMENT_MODE: 'production' }));

    await expect(svc.sendInvoiceEmail(samplePayload)).rejects.toMatchObject({
      status: 503,
      message: INVOICE_EMAIL_ERROR,
    });
  });

  it('omet les adresses et la réponse SMTP des journaux d’échec en mode démo', async () => {
    const logError = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const sendMail = jest.fn().mockRejectedValue(new Error(`Adresse refusée : ${testRecipient}`));
    (nodemailer.createTransport as jest.Mock).mockReturnValue({ sendMail });
    const svc = new MailService(
      makeConfig({
        ...smtpConfig,
        SMTP_DEPLOYMENT_MODE: 'demo',
        SMTP_TEST_RECIPIENT: testRecipient,
      }),
    );

    await expect(svc.sendInvoiceEmail(samplePayload)).rejects.toMatchObject({
      status: 503,
      message: "Impossible d'envoyer le courriel. Vérifiez la configuration SMTP.",
    });
    expect(logError.mock.calls).toEqual([["Échec d'envoi du courriel."]]);
  });
});
