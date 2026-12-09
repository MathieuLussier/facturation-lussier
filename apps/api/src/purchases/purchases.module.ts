import { Module } from '@nestjs/common';
import { PurchaseReceiptCleanup } from './purchase-receipt-cleanup';
import { PurchasesController } from './purchases.controller';
import { PurchasesService } from './purchases.service';

@Module({
  controllers: [PurchasesController],
  providers: [PurchasesService, PurchaseReceiptCleanup],
})
export class PurchasesModule {}
