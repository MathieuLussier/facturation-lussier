import 'reflect-metadata';
import { ConflictException, NotFoundException } from '@nestjs/common';
import { IssuerService } from './issuer.service';
import type { PrismaService } from '../prisma/prisma.service';
import { discardUpload, writeUpload } from '../uploads/upload-storage';

jest.mock('../uploads/upload-storage');

const logo = Buffer.from('Logo fictif');

function makeRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'i1',
    legalName: 'Lussier inc.',
    email: null,
    phone: null,
    addressLine: null,
    city: null,
    province: 'QC',
    postalCode: null,
    country: 'Canada',
    gstNumber: '123456789RT0001',
    qstNumber: '1234567890TQ0001',
    logoPath: null,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    ...overrides,
  };
}

function makePrisma() {
  const model = {
    findFirst: jest.fn(),
    create: jest.fn(),
    updateManyAndReturn: jest.fn(),
    upsert: jest.fn(),
  };
  return {
    prisma: { client: { issuerProfile: model } } as unknown as PrismaService,
    model,
  };
}

describe('IssuerService', () => {
  beforeEach(() => jest.clearAllMocks());
  it('get retourne null si aucun profil', async () => {
    const { prisma, model } = makePrisma();
    model.findFirst.mockResolvedValue(null);
    await expect(new IssuerService(prisma).get()).resolves.toBeNull();
  });

  it('get retourne le profil mappé (dates ISO)', async () => {
    const { prisma, model } = makePrisma();
    model.findFirst.mockResolvedValue(makeRow());
    const res = await new IssuerService(prisma).get();
    expect(res).toMatchObject({ legalName: 'Lussier inc.', gstNumber: '123456789RT0001' });
    expect(res?.createdAt).toBe('2026-01-01T00:00:00.000Z');
  });

  it('upsert fait un upsert atomique sur le verrou de singleton (slot=1)', async () => {
    const { prisma, model } = makePrisma();
    model.upsert.mockResolvedValue(makeRow());
    await new IssuerService(prisma).upsert({ legalName: 'Lussier inc.' });
    expect(model.upsert).toHaveBeenCalledWith({
      where: { slot: 1 },
      create: { legalName: 'Lussier inc.', slot: 1 },
      update: { legalName: 'Lussier inc.' },
    });
  });

  it('upsert met à jour le profil existant', async () => {
    const { prisma, model } = makePrisma();
    model.upsert.mockResolvedValue(makeRow({ city: 'Québec' }));
    const res = await new IssuerService(prisma).upsert({ legalName: 'Lussier inc.', city: 'Québec' });
    expect(model.upsert).toHaveBeenCalledWith({
      where: { slot: 1 },
      create: { legalName: 'Lussier inc.', city: 'Québec', slot: 1 },
      update: { legalName: 'Lussier inc.', city: 'Québec' },
    });
    expect(res.city).toBe('Québec');
  });

  it('get mappe logoPath', async () => {
    const { prisma, model } = makePrisma();
    model.findFirst.mockResolvedValue(makeRow({ logoPath: 'uploads/logo-1.png' }));
    const res = await new IssuerService(prisma).get();
    expect(res?.logoPath).toBe('uploads/logo-1.png');
  });

  it('updateLogo lève NotFound si aucun profil', async () => {
    const { prisma, model } = makePrisma();
    model.findFirst.mockResolvedValue(null);
    await expect(new IssuerService(prisma).updateLogo(logo, '.png')).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(model.updateManyAndReturn).not.toHaveBeenCalled();
    expect(writeUpload).not.toHaveBeenCalled();
  });

  it("updateLogo n'efface l'ancien fichier qu'après la mise à jour", async () => {
    const { prisma, model } = makePrisma();
    model.findFirst.mockResolvedValue(makeRow({ logoPath: 'uploads/logo-1.png' }));
    model.updateManyAndReturn.mockImplementation(({ data }) => {
      expect(discardUpload).not.toHaveBeenCalled();
      return [makeRow(data)];
    });
    const res = await new IssuerService(prisma).updateLogo(logo, '.png');
    expect(res.logoPath).toMatch(/^uploads\/logo-[0-9a-f-]{36}\.png$/);
    expect(model.updateManyAndReturn).toHaveBeenCalledWith({
      where: { id: 'i1', logoPath: 'uploads/logo-1.png' },
      data: { logoPath: res.logoPath },
    });
    expect(discardUpload).toHaveBeenCalledWith(expect.stringContaining('uploads/logo-1.png'));
  });

  it("updateLogo élimine son fichier si un autre téléversement l'a devancé", async () => {
    const { prisma, model } = makePrisma();
    model.findFirst.mockResolvedValue(makeRow({ logoPath: 'uploads/logo-1.png' }));
    model.updateManyAndReturn.mockResolvedValue([]);
    await expect(new IssuerService(prisma).updateLogo(logo, '.png')).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(discardUpload).toHaveBeenCalledTimes(1);
    expect(discardUpload).toHaveBeenCalledWith(jest.mocked(writeUpload).mock.calls[0][0]);
  });
});
