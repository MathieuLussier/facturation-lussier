import 'reflect-metadata';
import { validateSync } from 'class-validator';
import {
  PAYMENT_TERM_DAYS,
  type CreateClientRequest,
  type CreateProjectRequest,
} from '@facturation/core';
import { CreateClientDto } from '../clients/dto/create-client.dto';
import { UpdateClientDto } from '../clients/dto/update-client.dto';
import { CreateProjectDto } from './dto/create-project.dto';
import { UpdateProjectDto } from './dto/update-project.dto';

const client: CreateClientRequest = { companyName: 'Entreprise fictive', paymentTermDays: 45 };
const project: CreateProjectRequest = {
  companyId: 'client',
  name: 'Chantier fictif',
  billingContactIds: [],
  paymentTermDays: 60,
};

describe.each([
  ['POST client', CreateClientDto, client],
  ['PATCH client', UpdateClientDto, {}],
  ['POST chantier', CreateProjectDto, project],
  ['PATCH chantier', UpdateProjectDto, {}],
] as const)('%s', (_, Dto, fields) => {
  const errors = (paymentTermDays: unknown) =>
    validateSync(Object.assign(new Dto(), fields, { paymentTermDays }), {
      whitelist: true,
      forbidNonWhitelisted: true,
    }).map((error) => error.property);

  it('accepte les délais du sélecteur, le retrait et l’omission', () => {
    expect(PAYMENT_TERM_DAYS).toEqual([30, 45, 60, 90]);
    for (const days of [...PAYMENT_TERM_DAYS, null, undefined]) expect(errors(days)).toEqual([]);
  });

  it('rejette un délai hors liste, une date et les conversions implicites', () => {
    for (const days of [0, 31, -30, 45.5, '45', '', '2027-01-15', true, [30]]) {
      expect(errors(days)).toEqual(['paymentTermDays']);
    }
  });
});
