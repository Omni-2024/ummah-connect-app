import {
  Body,
  Controller,
  Get,
  Headers,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import { StripeService } from './stripe.service';
import { Public } from '../../auth/decorator/public.decorator';
import { Roles } from '../../auth/decorator/role.decorator';
import { UserRole } from '../../users/entities/abstract.user.entity';
import { CreateCheckoutDto, CreateCustomerDto } from './dto/strip.dto';

// Platform admin role(s) allowed to refund. Do NOT use BUSINESS_ADMIN: that is the
// provider role, and providers must not be able to refund payments.
// Replace UserRole.ADMIN with the role your admin panel uses.
const REFUND_ROLES = [UserRole.ADMIN];

@Controller('stripe')
export class StripeController {
  constructor(private readonly stripeService: StripeService) {}

  @Post()
  async createCustomer(@Body() createCustomer: CreateCustomerDto) {
    return await this.stripeService.createCustomer(createCustomer);
  }

  // Creates a Connect account OR a Global Payouts recipient, based on the provider's country
  @Roles([UserRole.BUSINESS_ADMIN])
  @Post('create-connected-account')
  async createConnectedAccount(@Body() body: { providerId: string }) {
    return await this.stripeService.createConnectedAccount(body.providerId);
  }

  // Stripe-hosted onboarding URL (Connect or recipient). Call only when the provider clicks.
  @Roles([UserRole.BUSINESS_ADMIN])
  @Get('onboarding-link')
  async generateOnboardingLink(@Query('accountId') accountId: string) {
    return await this.stripeService.generateOnboardingLink(accountId);
  }

  // Returns { payoutType, ready, chargesEnabled, payoutsEnabled } - gate the admin panel on `ready`
  @Roles([UserRole.BUSINESS_ADMIN])
  @Get('connected-account-status')
  async checkConnectedAccountStatus(@Query('accountId') accountId: string) {
    return await this.stripeService.checkConnectedAccountStatus(accountId);
  }

  @Roles([UserRole.USER, UserRole.BUSINESS_ADMIN])
  @Post('create-checkout-session')
  async createCheckout(
    @Body()
    createCheckoutDto: {
      userId: string;
      serviceId: string;
      mode: 'embedded' | 'hosted';
      platform?: string;
    },
  ) {
    return await this.stripeService.createCheckout(createCheckoutDto);
  }

  @Roles([UserRole.USER, UserRole.BUSINESS_ADMIN])
  @Get('session-status')
  async sessionStatus(@Query('sessionId') sessionId: string) {
    return await this.stripeService.sessionStatus({ sessionId: sessionId });
  }

  @Roles([UserRole.USER, UserRole.BUSINESS_ADMIN])
  @Post('create-payment-intent')
  async createPaymentIntent(@Body() createPaymentIntentDto: CreateCheckoutDto) {
    return await this.stripeService.createPaymentIntent(createPaymentIntentDto);
  }

  // Admin refund / cancel, full or partial, for both payout routes.
  // Body: { paymentId: string, amount?: number }  (amount in cents; omit for a full refund)
  @Roles(REFUND_ROLES)
  @Post('admin/refund')
  async adminRefund(@Body() body: { paymentId: string; amount?: number }) {
    return await this.stripeService.adminRefund(body.paymentId, body.amount);
  }

  @Post('webhook')
  @Public()
  async stripeWebhook(
    @Req() request: RawBodyRequest<Request>,
    @Headers('stripe-signature') signature: string,
  ) {
    const rawBody = request.rawBody;
    return await this.stripeService.stripeWebhook({ rawBody, signature });
  }

  // Global Payouts (v2 thin events): payout posted / failed / cancelled
  @Post('webhook-v2')
  @Public()
  async stripeV2Webhook(
    @Req() request: RawBodyRequest<Request>,
    @Headers('stripe-signature') signature: string,
  ) {
    const rawBody = request.rawBody;
    return await this.stripeService.stripeV2Webhook({ rawBody, signature });
  }

  // TEMPORARY TEST ENDPOINT - delete before deploying.
  // Runs the Connect release job and the Global Payouts job once. Refuses to run in production.
  @Post('test-run-payouts')
  @Public()
  async testRunPayouts() {
    return await this.stripeService.runProviderPayoutsManually();
  }
}
