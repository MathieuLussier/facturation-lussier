import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ConfigModule } from '@nestjs/config';
import { ThrottlerModule } from '@nestjs/throttler';
import { PrismaModule } from './prisma/prisma.module';
import { HealthModule } from './health/health.module';
import { AuthModule } from './auth/auth.module';
import { UsersModule } from './users/users.module';
import { ClientsModule } from './clients/clients.module';
import { IssuerModule } from './issuer/issuer.module';
import { InvoicesModule } from './invoices/invoices.module';
import { ContactsModule } from './contacts/contacts.module';
import { ProjectsModule } from './projects/projects.module';
import { ProductsModule } from './products/products.module';
import { PurchasesModule } from './purchases/purchases.module';
import { JwtAuthGuard } from './auth/guards/jwt-auth.guard';
import { RolesGuard } from './auth/guards/roles.guard';
import { validateEnv } from './config/env.validation';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: ['../../.env'],
      validate: validateEnv,
    }),
    // Plafond par défaut appliqué aux routes protégées par un ThrottlerGuard
    // (login, envoi/rappel de factures). Les routes sensibles resserrent la
    // limite via @Throttle().
    ThrottlerModule.forRoot([
      {
        ttl: 60_000,
        limit: 10,
      },
    ]),
    PrismaModule,
    HealthModule,
    AuthModule,
    UsersModule,
    ClientsModule,
    IssuerModule,
    InvoicesModule,
    ContactsModule,
    ProjectsModule,
    ProductsModule,
    PurchasesModule,
  ],
  providers: [
    // JwtAuthGuard global — toutes les routes protégées par défaut
    {
      provide: APP_GUARD,
      useClass: JwtAuthGuard,
    },
    // RolesGuard global — vérifie @Roles() après authentification
    {
      provide: APP_GUARD,
      useClass: RolesGuard,
    },
  ],
})
export class AppModule {}
