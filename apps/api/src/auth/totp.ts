import { BadRequestException, ConflictException, UnauthorizedException } from '@nestjs/common';
import * as Iron from '@hapi/iron';
import { createHash, hkdfSync, randomBytes } from 'node:crypto';
import { Secret, TOTP } from 'otpauth';
import { toDataURL } from 'qrcode';
import type { AuthenticatedSession } from './jwt.strategy';

interface Factor {
  id: string;
  totpSecret: string | null;
  totpLastCounter: number | null;
  recoveryHashes: string[];
}

function recoveryHash(code: string) {
  return createHash('sha256').update(code.replace(/[\s-]/g, '').toLowerCase()).digest('hex');
}

export function newRecoveryCodes() {
  const codes = Array.from({ length: 10 }, () =>
    randomBytes(16).toString('hex').match(/.{8}/g)!.join('-'),
  );
  return { codes, recoveryHashes: codes.map(recoveryHash) };
}

export class Totp {
  constructor(private readonly key: string) {}

  // Clés distinctes par usage et par compte. Conserver la clé racine lors
  // des rotations JWT ou rechiffrer les secrets avant de la remplacer.
  private password(scope: string) {
    return Buffer.from(
      hkdfSync('sha256', this.key, '', 'facturation:totp:v1:' + scope, 32),
    ).toString('base64url');
  }

  assertInactive(enabled: boolean) {
    if (enabled) throw new ConflictException('Double authentification déjà active.');
  }

  async begin(session: AuthenticatedSession) {
    const otp = new TOTP({
      issuer: 'Lussier Facturation',
      label: session.email,
      secret: new Secret({ size: 20 }),
    });
    const setup = await Iron.seal(otp.secret.base32, this.password('setup:' + session.sessionId), {
      ...Iron.defaults,
      ttl: 10 * 60_000,
    });
    return { setup, qr: await toDataURL(otp.toString(), { width: 288 }) };
  }

  async confirm(session: AuthenticatedSession, setup: string, code: string) {
    let secret: string;
    try {
      secret = await Iron.unseal(setup, this.password('setup:' + session.sessionId), {
        ...Iron.defaults,
        timestampSkewSec: 0,
      });
    } catch {
      throw new BadRequestException('Appairage invalide ou expiré. Recommencez la configuration.');
    }
    const totpLastCounter = this.counter(secret, code, null);
    const totpSecret = await Iron.seal(
      secret,
      this.password('secret:' + session.id),
      Iron.defaults,
    );
    return { totpSecret, totpLastCounter };
  }

  private counter(secret: string, token: string, last: number | null) {
    const otp = new TOTP({ secret });
    const timestamp = Date.now();
    const counter = otp.counter({ timestamp });
    if ((last !== null && counter <= last) || otp.validate({ token, timestamp, window: 0 }) !== 0) {
      throw new BadRequestException(
        'Code incorrect, expiré ou déjà utilisé. Essayez le prochain code.',
      );
    }
    return counter;
  }

  async verifyApp(user: Factor, code: string) {
    if (!user.totpSecret) throw new BadRequestException('Double authentification inactive.');
    const secret: string = await Iron.unseal(
      user.totpSecret,
      this.password('secret:' + user.id),
      Iron.defaults,
    );
    return { totpLastCounter: this.counter(secret, code, user.totpLastCounter) };
  }

  // Les modifications retournées sont appliquées sous verrou dans la
  // transaction de connexion. Aucun jeton intermédiaire ne donne accès à l’API.
  async login(user: Factor, code?: string) {
    if (!code) {
      throw new UnauthorizedException({ code: 'TOTP_REQUIRED', message: 'Code requis.' });
    }
    if (/^\d{6}$/.test(code)) {
      try {
        return await this.verifyApp(user, code);
      } catch (error) {
        if (!(error instanceof BadRequestException)) throw error;
      }
    } else {
      const hash = recoveryHash(code);
      if (user.recoveryHashes.includes(hash)) {
        return { recoveryHashes: user.recoveryHashes.filter((value) => value !== hash) };
      }
    }
    throw new UnauthorizedException({
      code: 'TOTP_INVALID',
      message: 'Code incorrect, expiré ou déjà utilisé.',
    });
  }
}
