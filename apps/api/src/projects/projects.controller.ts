import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { Project } from '@facturation/core';
import { ProjectsService } from './projects.service';
import { CreateProjectDto } from './dto/create-project.dto';
import { InitialDoubleTripRateDto } from './dto/initial-double-trip-rate.dto';
import { UpdateProjectDto } from './dto/update-project.dto';

// Routes protégées par le JwtAuthGuard global : tout utilisateur authentifié.
@ApiTags('Projects')
@Controller('projects')
export class ProjectsController {
  constructor(private readonly projects: ProjectsService) {}

  @Get()
  list(
    @Query('companyId') companyId?: string,
    @Query('includeArchived') includeArchived?: string,
  ): Promise<Project[]> {
    return this.projects.list(companyId, includeArchived === 'true');
  }

  @Get(':id')
  findOne(@Param('id') id: string): Promise<Project> {
    return this.projects.findById(id);
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  create(@Body() dto: CreateProjectDto): Promise<Project> {
    return this.projects.create({
      companyId: dto.companyId,
      name: dto.name,
      status: dto.status,
      notes: dto.notes,
      paymentTermDays: dto.paymentTermDays,
      hourlyRateCents: dto.hourlyRateCents,
      doubleTripEnabled: dto.doubleTripEnabled,
      doubleTripRateBps: dto.doubleTripRateBps,
      billingContactIds: dto.billingContactIds ?? [],
    });
  }

  @Patch(':id')
  update(@Param('id') id: string, @Body() dto: UpdateProjectDto): Promise<Project> {
    return this.projects.update(id, {
      name: dto.name,
      status: dto.status,
      notes: dto.notes,
      paymentTermDays: dto.paymentTermDays,
      hourlyRateCents: dto.hourlyRateCents,
      doubleTripEnabled: dto.doubleTripEnabled,
      doubleTripRateBps: dto.doubleTripRateBps,
      doubleTripEffectiveFrom: dto.doubleTripEffectiveFrom,
      expectedUpdatedAt: dto.expectedUpdatedAt,
      billingContactIds: dto.billingContactIds ?? undefined,
    });
  }

  @Patch(':id/initial-double-trip-rate')
  @HttpCode(HttpStatus.NO_CONTENT)
  initializeDoubleTripRate(
    @Param('id') id: string,
    @Body() dto: InitialDoubleTripRateDto,
  ): Promise<void> {
    return this.projects.initializeDoubleTripRate(id, dto.doubleTripRateBps);
  }

  @Patch(':id/archive')
  archive(@Param('id') id: string): Promise<Project> {
    return this.projects.archive(id);
  }

  @Patch(':id/unarchive')
  unarchive(@Param('id') id: string): Promise<Project> {
    return this.projects.unarchive(id);
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  remove(@Param('id') id: string): Promise<void> {
    return this.projects.remove(id);
  }
}
