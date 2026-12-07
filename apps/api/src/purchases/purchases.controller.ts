import { Body, Controller, Get, Param, Patch, Post, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { CreatePurchaseDto, ListPurchasesQuery, UpdatePurchaseDto } from './dto/purchase.dto';
import { PurchasesService } from './purchases.service';

@ApiTags('Purchases')
@Controller('purchases')
export class PurchasesController {
  constructor(private readonly purchases: PurchasesService) {}

  @Get()
  list(@Query() query: ListPurchasesQuery) {
    return this.purchases.list(query);
  }

  @Post()
  create(@Body() input: CreatePurchaseDto) {
    return this.purchases.create(input);
  }

  @Patch(':id')
  update(@Param('id') id: string, @Body() input: UpdatePurchaseDto) {
    return this.purchases.update(id, input);
  }
}
