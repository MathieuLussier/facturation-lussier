import { Reflector } from '@nestjs/core';
import { ExecutionContextHost } from '@nestjs/core/helpers/execution-context-host';
import { ExpressAdapter } from '@nestjs/platform-express';
import { ThrottlerException, ThrottlerGuard, ThrottlerStorageService } from '@nestjs/throttler';
import type { Express, Request } from 'express';
import { trustedCaddyAddress } from './trusted-proxy';

const caddy = '192.0.2.6';
const clientA = '198.51.100.11';
const clientB = '198.51.100.12';

function request(peer: string, forwarded: string, trusted?: string): Request {
  const app = new ExpressAdapter().getInstance<Express>();
  app.set('trust proxy', trustedCaddyAddress(trusted));
  return Object.assign(Object.create(app.request) as Request, {
    socket: { remoteAddress: peer },
    headers: { 'x-forwarded-for': forwarded },
  });
}

describe('Adresse utilisée pour limiter le débit', () => {
  it('utilise le pair direct par défaut et ignore les en-têtes des pairs non approuvés', () => {
    expect(request(caddy, clientA).ip).toBe(caddy);
    expect(request(clientB, clientA, caddy).ip).toBe(clientB);
    expect(request('::ffff:' + caddy, clientA, caddy).ip).toBe(clientA);
    expect(() => trustedCaddyAddress('0.0.0.0/0')).toThrow();
    expect(() => trustedCaddyAddress('loopback')).toThrow();
  });

  it('accorde deux quotas indépendants derrière Caddy sur la même route', async () => {
    class TestRoute {
      login() {}
    }
    const storage = new ThrottlerStorageService();
    const guard = new ThrottlerGuard([{ limit: 1, ttl: 60000 }], storage, new Reflector());
    await guard.onModuleInit();
    const context = (client: string) =>
      new ExecutionContextHost(
        [request(caddy, client, caddy), { header: jest.fn() }],
        TestRoute,
        TestRoute.prototype.login,
      );

    try {
      await expect(guard.canActivate(context(clientA))).resolves.toBe(true);
      await expect(guard.canActivate(context(clientA))).rejects.toThrow(ThrottlerException);
      await expect(guard.canActivate(context(clientB))).resolves.toBe(true);
    } finally {
      storage.onApplicationShutdown();
    }
  });
});
