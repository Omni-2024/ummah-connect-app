import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query,
} from '@nestjs/common';

import { Roles } from '../auth/decorator/role.decorator';
import { Public } from '../auth/decorator/public.decorator';
import { UserRole } from 'src/users/entities/abstract.user.entity';
import { ServiceService } from './services.service';
import { ServiceDetailService } from './service.detail.service';
import {
  ApproveServiceDto,
  CreateServiceDto,
  UpdateServiceDto,
} from './dto/service.dto';

@Controller('service')
export class ServiceController {
  constructor(
    private readonly serviceService: ServiceService,
    private readonly serviceDetailService: ServiceDetailService,
  ) {}

  @Roles([UserRole.ADMIN, UserRole.ROOT, UserRole.BUSINESS_ADMIN])
  @Post()
  async create(@Body() createServiceDto: CreateServiceDto) {
    return await this.serviceService.create(createServiceDto);
  }

  @Public()
  @Get('/all')
  async findAll(
    @Query('limit') limit?: number,
    @Query('offset') offset?: number,
    @Query('search') search?: string,
    @Query('provider') providerId?: string,
    @Query('userId') userId?: string,
    @Query('providers[]') providerIds?: string[],
    @Query('profession') professionId?: string,
    @Query('professions') professionIds?: string[],
    @Query('type') typeId?: string,
    @Query('types') typeIds?: string[],
    @Query('specialty') specialtyId?: string,
    @Query('specialties') specialtyIds?: string[],
    @Query('cmeUp') upperCmeRange?: number,
    @Query('cmeDown') lowerCmeRange?: number,
    @Query('isPublished') isPublished?: boolean,
    @Query('isApproved') isApproved?: boolean,
    @Query('isArchived') isArchived?: boolean,
    @Query('isPopular') isPopular?: boolean,
  ) {
    if (isPublished === undefined) {
      isPublished = true;
    }
    if (isArchived === undefined) {
      isArchived = false;
    }
    if (isApproved === undefined) {
      isApproved = true;
    }
    if (isPopular === undefined) {
      isPopular = false;
    }
    if (providerId) {
      return await this.serviceService.findAllByProviders({
        limit,
        offset,
        providerId,
        isPublished,
        isArchived,
        isApproved,
        userId,
      });
    } else {
      return await this.serviceService.search({
        limit,
        offset,
        search,
        professionId,
        typeId,
        specialtyId,
        typeIds,
        professionIds,
        specialtyIds,
        upperCmeRange,
        lowerCmeRange,
        isPublished,
        isApproved,
        isArchived,
        providerIds,
        isPopular,
        userId,
      });
    }
  }

  @Public()
  @Get(':id')
  async findOne(@Param('id') id: string) {
    return this.serviceService.findOne({ id });
  }

  @Public()
  @Get('detail/:id')
  async findOneDetail(@Param('id') id: string) {
    return this.serviceDetailService.findOneDetail({ id });
  }

  @Public()
  @Get('detail/slug/:slug')
  async findOneDetailBySlug(@Param('slug') slug: string) {
    return this.serviceDetailService.findOneDetailBySlug({ slug });
  }

  @Roles([UserRole.ADMIN, UserRole.ROOT, UserRole.BUSINESS_ADMIN])
  @Patch(':id')
  async update(
    @Param('id') id: string,
    @Body() updateServiceDto: UpdateServiceDto,
  ) {
    return await this.serviceService.update({ ...updateServiceDto, id });
  }

  @Roles([UserRole.ADMIN, UserRole.ROOT])
  @Patch('/approve/:id')
  async approve(
    @Param('id') id: string,
    @Body() approveServiceDto: ApproveServiceDto,
  ) {
    return await this.serviceService.approve({ ...approveServiceDto, id });
  }

  @Roles([UserRole.ADMIN, UserRole.ROOT])
  @Delete(':id')
  async remove(@Param('id') id: string) {
    return await this.serviceService.remove({ id });
  }

  @Public()
  @Get('/all/services')
  async findAllServices(
    @Query('limit') limit?: number,
    @Query('offset') offset?: number,
  ) {
    return await this.serviceService.findAll({
      limit,
      offset,
    });
  }
}
