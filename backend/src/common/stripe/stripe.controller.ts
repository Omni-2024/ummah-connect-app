import {
  Body,
  Controller,
  Get,
  Headers,
  Post,
  Query,
  Req,
  BadRequestException,
  ForbiddenException,
} from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import type { Request } from 'express';
import { StripeService } from './stripe.service';
import { Public } from '../../auth/decorator/public.decorator';
import { Roles } from '../../auth/decorator/role.decorator';
import { UserRole } from '../../users/entities/abstract.user.entity';
import { CreateCheckoutDto, CreateCustomerDto } from './dto/strip.dto';
import * as paymentAccess from '../../payment/payment-access';
const REFUND_ROLES = [UserRole.ADMIN, UserRole.ROOT];
const BUYER_ROLES = [UserRole.USER, UserRole.BUSINESS_ADMIN];

@Controller('stripe')
export class StripeController {
  constructor(private readonly stripeService: StripeService) {}

  @Roles(BUYER_ROLES)
  @Post()
  async createCustomer(
    @Req() req: paymentAccess.AuthRequest,
    @Body() dto: CreateCustomerDto,
  ) {
    paymentAccess.own(req, dto.userId);
    return this.stripeService.createCustomer(dto);
  }

  @Roles([UserRole.BUSINESS_ADMIN])
  @Post('create-connected-account')
  async createConnectedAccount(
    @Req() req: paymentAccess.AuthRequest,
    @Body() body: { providerId: string },
  ) {
    const user = paymentAccess.own(req, body.providerId);
    if (user.role !== UserRole.BUSINESS_ADMIN) throw new ForbiddenException();
    return this.stripeService.createConnectedAccount(user.id);
  }

  @Roles([UserRole.BUSINESS_ADMIN])
  @Get('onboarding-link')
  async generateOnboardingLink(
    @Req() req: paymentAccess.AuthRequest,
    @Query('accountId') accountId: string,
  ) {
    const user = paymentAccess.own(req, accountId);
    if (user.role !== UserRole.BUSINESS_ADMIN) throw new ForbiddenException();
    return this.stripeService.generateOnboardingLink(user.id);
  }

  @Roles([UserRole.BUSINESS_ADMIN])
  @Get('connected-account-status')
  async checkConnectedAccountStatus(
    @Req() req: paymentAccess.AuthRequest,
    @Query('accountId') accountId: string,
  ) {
    const user = paymentAccess.own(req, accountId);
    if (user.role !== UserRole.BUSINESS_ADMIN) throw new ForbiddenException();
    return this.stripeService.checkConnectedAccountStatus(user.id);
  }

  @Roles(BUYER_ROLES)
  @Post('create-checkout-session')
  async createCheckout(
    @Req() req: paymentAccess.AuthRequest,
    @Body()
    dto: {
      userId: string;
      serviceId: string;
      mode: 'embedded' | 'hosted';
      platform?: string;
    },
  ) {
    paymentAccess.own(req, dto.userId);
    return this.stripeService.createCheckout(dto);
  }

  @Roles(BUYER_ROLES)
  @Get('session-status')
  async sessionStatus(
    @Req() req: paymentAccess.AuthRequest,
    @Query('sessionId') sessionId: string,
  ) {
    return this.stripeService.sessionStatus({
      sessionId,
      actorId: paymentAccess.actor(req).id,
    });
  }

  @Roles(BUYER_ROLES)
  @Post('create-payment-intent')
  async createPaymentIntent(
    @Req() req: paymentAccess.AuthRequest,
    @Body() dto: CreateCheckoutDto,
  ) {
    paymentAccess.own(req, dto.userId);
    return this.stripeService.createPaymentIntent(dto);
  }

  @Roles(REFUND_ROLES)
  @Post('admin/refund')
  async adminRefund(
    @Req() req: paymentAccess.AuthRequest,
    @Body() body: { paymentId: string; amount?: number },
    @Headers('idempotency-key') requestId?: string,
  ) {
    paymentAccess.admin(req);
    if (
      !body ||
      typeof body.paymentId !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        body.paymentId,
      )
    )
      throw new BadRequestException('Invalid paymentId');
    if (
      body.amount !== undefined &&
      (!Number.isSafeInteger(body.amount) || body.amount <= 0)
    )
      throw new BadRequestException('Invalid refund amount (minor units)');
    if (body.amount !== undefined && !requestId)
      throw new BadRequestException(
        'Idempotency-Key (UUID) required for partial refunds',
      );
    if (
      requestId &&
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        requestId,
      )
    )
      throw new BadRequestException('Invalid idempotency key');
    return this.stripeService.adminRefund(
      body.paymentId,
      body.amount,
      requestId,
    );
  }

  @Post('webhook')
  @Public()
  async stripeWebhook(
    @Req() request: RawBodyRequest<Request>,
    @Headers('stripe-signature') signature: string,
  ) {
    return this.stripeService.stripeWebhook({
      rawBody: request.rawBody,
      signature,
    });
  }

  @Post('webhook-v2')
  @Public()
  async stripeV2Webhook(
    @Req() request: RawBodyRequest<Request>,
    @Headers('stripe-signature') signature: string,
  ) {
    return this.stripeService.stripeV2Webhook({
      rawBody: request.rawBody,
      signature,
    });
  }

  // @Roles(REFUND_ROLES)
  @Public()
  @Post('test-run-payouts')
  async testRunPayouts() {
    return this.stripeService.runProviderPayoutsManually();
  }
}
