import {
  Controller,
  Get,
  Param,
  Query,
  Req,
  NotFoundException,
  ForbiddenException,
  ParseUUIDPipe,
} from '@nestjs/common';
import { PaymentService } from './payment.service';
import { Roles } from '../auth/decorator/role.decorator';
import { UserRole } from '../users/entities/abstract.user.entity';
import { PaymentStatsQueryDto } from './dto/payment-stats.dto';
import * as paymentAccess from './payment-access';

const READ = [
  UserRole.USER,
  UserRole.BUSINESS_ADMIN,
  UserRole.ADMIN,
  UserRole.ROOT,
];
@Controller('payment')
export class PaymentController {
  constructor(private readonly paymentService: PaymentService) {}
  // No public POST/PATCH/DELETE for financial records. Only trusted Stripe
  // handlers and audited internal services may create/change/delete records.
  private scope(req: paymentAccess.AuthRequest, providerId?: string) {
    const user = paymentAccess.actor(req);
    if (user.role === UserRole.USER) {
      if (providerId) throw new ForbiddenException();
      return { userId: user.id };
    }
    if (user.role === UserRole.BUSINESS_ADMIN) {
      if (providerId && providerId !== user.id) throw new ForbiddenException();
      return { providerId: user.id };
    }
    return providerId ? { providerId } : {};
  }

  @Roles(READ)
  @Get('user')
  async getAllPaymentsByUserId(
    @Req() req: paymentAccess.AuthRequest,
    @Query('userId') userId?: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ) {
    const user = paymentAccess.actor(req);
    const target = userId ?? user.id;
    if (user.role === UserRole.USER || user.role === UserRole.BUSINESS_ADMIN) {
      if (target !== user.id) throw new ForbiddenException();
    }
    const paging = paymentAccess.page(limit, offset);
    // Buyer history, even for business accounts buying other services.
    return this.paymentService.listScoped(
      { userId: target },
      paging.limit,
      paging.offset,
    );
  }

  @Roles(READ)
  @Get()
  async getAllPayments(
    @Req() req: paymentAccess.AuthRequest,
    @Query('providerId') providerId?: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ) {
    const paging = paymentAccess.page(limit, offset);
    return this.paymentService.listScoped(
      this.scope(req, providerId),
      paging.limit,
      paging.offset,
    );
  }

  @Roles(READ)
  @Get('service/:serviceId')
  async getAllPaymentsByServiceId(
    @Req() req: paymentAccess.AuthRequest,
    @Param('serviceId', ParseUUIDPipe) serviceId: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ) {
    const paging = paymentAccess.page(limit, offset);
    return this.paymentService.listScoped(
      { ...this.scope(req), serviceId },
      paging.limit,
      paging.offset,
    );
  }

  @Roles(READ)
  @Get('single/payment')
  async getAllPaymentsByServiceIdAndUserId(
    @Req() req: paymentAccess.AuthRequest,
    @Query('userId', ParseUUIDPipe) userId: string,
    @Query('serviceId', ParseUUIDPipe) serviceId: string,
  ) {
    const user = paymentAccess.actor(req);
    if (user.role === UserRole.USER && userId !== user.id)
      throw new ForbiddenException();
    // Buyer history for oneself; otherwise provider-owned or platform admin only.
    const scope =
      user.id === userId ? { userId } : { ...this.scope(req), userId };
    const result = await this.paymentService.listScoped(
      { ...scope, serviceId },
      1,
      0,
    );
    if (!result.data.length) throw new NotFoundException();
    return result.data[0];
  }

  @Roles([UserRole.BUSINESS_ADMIN, UserRole.ADMIN, UserRole.ROOT])
  @Get('stats/summary')
  async getPaymentStats(
    @Req() req: paymentAccess.AuthRequest,
    @Query() query: PaymentStatsQueryDto,
  ) {
    const user = paymentAccess.actor(req);
    if (user.role === UserRole.USER) throw new ForbiddenException();
    const scope = this.scope(req, query.providerId ?? undefined);
    if (scope.providerId)
      return this.paymentService.getProviderPaymentStats(
        scope.providerId,
        query,
      );
    return this.paymentService.getGlobalPaymentStats(query);
  }

  @Roles(READ)
  @Get(':id')
  async getPaymentById(
    @Req() req: paymentAccess.AuthRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    const user = paymentAccess.actor(req);
    let result = await this.paymentService.listScoped(
      { ...this.scope(req), id },
      1,
      0,
    );
    if (!result.data.length && user.role === UserRole.BUSINESS_ADMIN)
      result = await this.paymentService.listScoped(
        { userId: user.id, id },
        1,
        0,
      );
    if (!result.data.length) throw new NotFoundException();
    return { status: 200, data: result.data[0] };
  }
}
