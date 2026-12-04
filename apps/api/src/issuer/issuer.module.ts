import { Module } from '@nestjs/common';
import { IssuerController, IssuerLogoController } from './issuer.controller';
import { IssuerService } from './issuer.service';

@Module({
  controllers: [IssuerController, IssuerLogoController],
  providers: [IssuerService],
  exports: [IssuerService],
})
export class IssuerModule {}
