import {
  BadRequestException,
  forwardRef,
  HttpStatus,
  Inject,
  Injectable,
} from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { randomUUID } from 'crypto';

import Stripe from 'stripe';
import * as countries from 'i18n-iso-countries';
import { ConfigService } from '@nestjs/config';
import { UsersService } from '../../users/users.service';
import { UserRepository } from '../../users/user.repository';
import { ServiceRepository } from '../../services/service.repository';
import { AbstractServiceEntity } from '../../services/entities/abstract.service.entity';
import { EnrollUserDto } from '../../enrollments/dto/enrollment.dto';
import {
  CreateCheckoutDto,
  GetSessionStatusResponseDto,
} from './dto/strip.dto';
import { UserEntity } from '../../users/entities/user.entity';
import { PurchaseType } from './dto/stripe.entity';
import { AbstractProfessionCategoryEntity } from '../../categories/profession/entities/abstract.profession.entity';
import { ProfessionRepository } from '../../categories/profession/profession.repository';
import { UpsertPaymentDto } from '../../payment/dto/payment.dto';
import { PaymentService } from '../../payment/payment.service';
import { EmailService } from '../email/email.service';

// eslint-disable-next-line @typescript-eslint/no-var-requires
countries.registerLocale(require('i18n-iso-countries/langs/en.json'));

export type PayoutType = 'connect' | 'global_payouts' | 'unsupported';

// Customer-facing checkout / presentment currency.
// Do NOT assume this is also the platform settlement currency. A UK Stripe
// account can accept USD and settle the charge into GBP. Held Connect
// transfers therefore use the charge's actual balance transaction currency.
const CHECKOUT_CURRENCY = 'usd';

@Injectable()
export class StripeService {
  private readonly stripe: Stripe;
  private readonly baseUrl;
  private readonly r2BaseUrl;
  private readonly webhookSecret;
  private readonly commissionStr;
  private readonly commissionPercentage;

  // Global Payouts (v2 API) settings
  private readonly payoutsKey?: string;
  private readonly v2WebhookSecret?: string;
  private readonly connectCountries: Set<string>;
  private readonly recipientCountries: Set<string>;
  private readonly localRailCountries: Set<string>;
  private payoutJobRunning = false;
  private releaseJobRunning = false;
  // true = UK/US provider money is held on the platform and released after the hold period
  private readonly holdConnectFunds: boolean;

  constructor(
    private readonly configService: ConfigService,
    @Inject(forwardRef(() => UsersService))
    private readonly userService: UsersService,
    private readonly userRepo: UserRepository,
    private readonly serviceRepo: ServiceRepository,
    private readonly professionRepo: ProfessionRepository,
    private readonly paymentService: PaymentService,
    private readonly emailService: EmailService,
  ) {
    this.r2BaseUrl =
      this.configService.getOrThrow<string>('R2_PUBLIC_BASE_URL');
    this.commissionStr = this.configService.getOrThrow<string>(
      'STRIPE_COMMISSION_PERCENTAGE',
    );
    const commissionNum = Number(this.commissionStr);

    if (
      Number.isNaN(commissionNum) ||
      commissionNum < 0 ||
      commissionNum > 100
    ) {
      throw new Error('Invalid STRIPE_COMMISSION_PERCENTAGE');
    }

    this.commissionPercentage = commissionNum / 100;
    const stripeSecret = this.configService.getOrThrow<string>('STRIPE_SECRET');
    this.stripe = new Stripe(stripeSecret);
    this.baseUrl = this.configService.getOrThrow<string>('APP_BASE_URL');
    this.webhookSecret = this.configService.getOrThrow<string>(
      'STRIPE_WEBHOOK_SECRET',
    );

    // Optional until Global Payouts is configured, so existing Connect flows keep working.
    this.payoutsKey = this.configService.get<string>('STRIPE_PAYOUTS_KEY');
    this.v2WebhookSecret = this.configService.get<string>(
      'STRIPE_V2_WEBHOOK_SECRET',
    );
    this.connectCountries = this.parseCountryList(
      this.configService.get<string>('CONNECT_COUNTRIES', 'GB,US'),
    );
    this.recipientCountries = this.parseCountryList(
      this.configService.get<string>('RECIPIENT_COUNTRIES', 'EG'),
    );
    // Countries where Stripe lists the payout method as "Local bank method".
    // Everything else uses the swift capability (Egypt, Sri Lanka, ...).
    this.localRailCountries = this.parseCountryList(
      this.configService.get<string>('LOCAL_RAIL_COUNTRIES', ''),
    );
    this.holdConnectFunds =
      this.configService.get<string>('CONNECT_HOLD_ENABLED') === 'true';
  }

  // ---------------------------------------------------------------------------
  // Helpers: country + payout routing
  // ---------------------------------------------------------------------------

  private parseCountryList(value: string): Set<string> {
    return new Set(
      value
        .split(',')
        .map((c) => c.trim().toUpperCase())
        .filter(Boolean),
    );
  }

  /** "Egypt" -> "EG". Throws if the stored country name isn't recognised. */
  private toIso(countryName: string): string {
    const iso = countries.getAlpha2Code((countryName ?? '').trim(), 'en');
    if (!iso) {
      throw new BadRequestException(`Unknown country: "${countryName}"`);
    }
    return iso;
  }

  /**
   * Decides how a provider is paid. Already-onboarded providers keep their
   * existing route; new providers are routed by country.
   */
  getProviderPayoutType(provider: any): PayoutType {
    if (provider.stripeConnectAccountId) return 'connect';
    if (provider.stripeRecipientAccountId) return 'global_payouts';

    const iso = this.toIso(provider.country);
    if (this.connectCountries.has(iso)) return 'connect';
    if (this.recipientCountries.has(iso)) return 'global_payouts';
    return 'unsupported';
  }

  /**
   * Stripe's recipient capability for a country.
   * "Wire" payout-method countries (Egypt, Sri Lanka, ...) use the `swift` capability;
   * "Local bank method" countries use `local`.
   */
  private recipientCapability(iso: string): 'swift' | 'local' {
    return this.localRailCountries.has(iso) ? 'local' : 'swift';
  }

  /** Minimal wrapper for Stripe's v2 REST API (Global Payouts). */
  private async stripeV2<T>(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
    idempotencyKey?: string,
  ): Promise<T> {
    if (!this.payoutsKey) {
      throw new BadRequestException(
        'Global Payouts is not configured (STRIPE_PAYOUTS_KEY)',
      );
    }
    const res = await fetch(`https://api.stripe.com${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.payoutsKey}`,
        'Stripe-Version': '2026-10-28.endive',
        'Content-Type': 'application/json',
        ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const json: any = await res.json();
    if (!res.ok) {
      throw new BadRequestException(
        json?.error?.message ?? 'Stripe v2 request failed',
      );
    }
    return json as T;
  }

  // ---------------------------------------------------------------------------
  // Customers
  // ---------------------------------------------------------------------------

  async createCustomer(customerRegisterDto: {
    userId: string;
    name: string;
    email: string;
  }) {
    //need to remove any after updating common
    const user: any = await this.userService.getUser(
      customerRegisterDto.userId,
    );

    if (!user.stripeCustomerId) {
      const customer = await this.stripe.customers.create({
        name: customerRegisterDto.name,
        email: customerRegisterDto.email,
      });
      await this.userService.updateCustomerId(
        customerRegisterDto.userId,
        customer.id,
      );
    }

    return { status: HttpStatus.OK };
  }

  // ---------------------------------------------------------------------------
  // Provider payout accounts (Connect OR Global Payouts recipient)
  // ---------------------------------------------------------------------------

  /** Creates the right kind of payout account for the provider's country. */
  async createConnectedAccount(providerId: string) {
    const provider: any = await this.userRepo.findOneById(providerId);
    if (!provider) throw new BadRequestException('Provider not found');

    const type = this.getProviderPayoutType(provider);
    if (type === 'unsupported') {
      throw new BadRequestException(
        'Payouts are not yet available in your country',
      );
    }

    if (type === 'global_payouts') {
      return this.createRecipientAccount(provider);
    }

    // Connect (Express) – only for countries in CONNECT_COUNTRIES
    if (!provider.stripeConnectAccountId) {
      const account = await this.stripe.accounts.create({
        type: 'express',
        country: this.toIso(provider.country),
        email: provider.email,
        capabilities: {
          card_payments: { requested: true },
          transfers: { requested: true },
        },
      });

      provider.stripeConnectAccountId = account.id;
      await this.userRepo.update(provider);

      return {
        status: HttpStatus.OK,
        payoutType: 'connect',
        stripeConnectAccountId: account.id,
      };
    }

    return {
      status: HttpStatus.OK,
      payoutType: 'connect',
      stripeConnectAccountId: provider.stripeConnectAccountId,
    };
  }

  /** Global Payouts recipient (v2 Account with recipient configuration). */
  private async createRecipientAccount(provider: any) {
    if (!provider.stripeRecipientAccountId) {
      const iso = this.toIso(provider.country);
      const cap = this.recipientCapability(iso);

      const account = await this.stripeV2<{ id: string }>(
        'POST',
        '/v2/core/accounts',
        {
          contact_email: provider.email,
          display_name: provider.name,
          identity: {
            country: iso.toLowerCase(),
            entity_type: 'individual',
          },
          configuration: {
            recipient: {
              capabilities: { bank_accounts: { [cap]: { requested: true } } },
            },
          },
          include: ['identity', 'configuration.recipient', 'requirements'],
        },
      );

      provider.stripeRecipientAccountId = account.id;
      await this.userRepo.update(provider);
    }

    return {
      status: HttpStatus.OK,
      payoutType: 'global_payouts',
      recipientAccountId: provider.stripeRecipientAccountId,
    };
  }

  /**
   * Returns a Stripe-hosted onboarding URL. Links are single-use and short-lived,
   * so call this only when the provider clicks the button.
   */
  async generateOnboardingLink(providerId: string) {
    const provider: any = await this.userRepo.findOneById(providerId);
    if (!provider) throw new BadRequestException('Provider not found');

    // Make sure the account exists first (also validates the country).
    await this.createConnectedAccount(providerId);
    const fresh: any = await this.userRepo.findOneById(providerId);

    if (this.getProviderPayoutType(fresh) === 'global_payouts') {
      const link = await this.stripeV2<{ url: string }>(
        'POST',
        '/v2/core/account_links',
        {
          account: fresh.stripeRecipientAccountId,
          use_case: {
            type: 'account_onboarding',
            account_onboarding: {
              return_url: `${this.baseUrl}/dashboard/payments/onboarding/complete`,
              refresh_url: `${this.baseUrl}/dashboard/payments/onboarding/refresh`,
            },
          },
        },
      );
      return { url: link.url };
    }

    const accountLink = await this.stripe.accountLinks.create({
      account: fresh.stripeConnectAccountId,
      refresh_url: `${this.baseUrl}/dashboard/payments/onboarding/refresh`,
      return_url: `${this.baseUrl}/dashboard/payments/onboarding/complete`,
      type: 'account_onboarding',
    });

    return { url: accountLink.url };
  }

  /** One status shape for both account types. Use `ready` to gate the admin panel. */
  async checkConnectedAccountStatus(providerId: string) {
    const provider: any = await this.userRepo.findOneById(providerId);
    if (!provider) throw new BadRequestException('Provider not found');

    const type = this.getProviderPayoutType(provider);

    if (type === 'unsupported') {
      return {
        payoutType: type,
        ready: false,
        chargesEnabled: false,
        payoutsEnabled: false,
        reason: 'country_not_supported',
      };
    }

    if (type === 'global_payouts') {
      if (!provider.stripeRecipientAccountId) {
        return {
          payoutType: type,
          ready: false,
          chargesEnabled: false,
          payoutsEnabled: false,
        };
      }
      const { ready } = await this.getRecipientStatus(
        provider.stripeRecipientAccountId,
        this.toIso(provider.country),
      );
      return {
        payoutType: type,
        ready,
        chargesEnabled: ready,
        payoutsEnabled: ready,
      };
    }

    if (!provider.stripeConnectAccountId) {
      return {
        payoutType: type,
        ready: false,
        chargesEnabled: false,
        payoutsEnabled: false,
      };
    }

    const account = await this.stripe.accounts.retrieve(
      provider.stripeConnectAccountId,
    );
    return {
      payoutType: type,
      ready: !!(account.charges_enabled && account.payouts_enabled),
      chargesEnabled: account.charges_enabled,
      payoutsEnabled: account.payouts_enabled,
    };
  }

  private async getRecipientStatus(
    recipientAccountId: string,
    iso: string,
  ): Promise<{ ready: boolean }> {
    const acct: any = await this.stripeV2(
      'GET',
      `/v2/core/accounts/${recipientAccountId}?include[0]=configuration.recipient`,
    );
    const cap = this.recipientCapability(iso);
    // Verify this path against a real sandbox response and adjust if needed.
    const status =
      acct?.configuration?.recipient?.capabilities?.bank_accounts?.[cap]
        ?.status;
    return { ready: status === 'active' };
  }

  // ---------------------------------------------------------------------------
  // Checkout
  // ---------------------------------------------------------------------------

  async createCheckout(createCheckoutDto: {
    userId: string;
    serviceId: string;
    mode: 'embedded' | 'hosted';
    platform?: string;
  }) {
    const { platform = 'legacy' } = createCheckoutDto;

    const user: any = await this.userService.getUser(createCheckoutDto.userId);

    const stripeCustomerId = user.stripeCustomerId;

    if (!stripeCustomerId) {
      return { status: HttpStatus.NOT_FOUND, error: 'Customer not found' };
    }

    let price: number = 0;
    let productName: string = '';
    let productTagline: string = '';
    let productImage: string = '';
    let discount: number = 0;
    let discountEnabled: boolean = false;

    const service = await this.serviceRepo.getServiceById({
      id: createCheckoutDto.serviceId,
    });
    if (!service) {
      return { status: HttpStatus.NOT_FOUND, error: 'Service not found' };
    }

    productName = (service as AbstractServiceEntity).title;
    productTagline = (service as AbstractServiceEntity).tagline;
    productImage = (service as AbstractServiceEntity).coverImageUrl;
    price = (service as AbstractServiceEntity).price;
    discount = (service as AbstractServiceEntity).discount;
    discountEnabled = (service as AbstractServiceEntity).discountEnabled;

    const provider: any = await this.userService.getUser(service.providerId);

    if (discountEnabled && discount > 0) {
      price = price - (price / 100) * discount;
    }

    const amountInCents = Math.round(price * 100);
    const platformFeeAmount = Math.round(
      amountInCents * this.commissionPercentage,
    );
    const providerAmount = amountInCents - platformFeeAmount;

    const payoutType = this.getProviderPayoutType(provider);
    if (payoutType === 'unsupported') {
      return {
        status: HttpStatus.BAD_REQUEST,
        error: 'Provider cannot receive payouts yet',
      };
    }

    // Connect providers: split automatically at payment time.
    // Global Payouts providers: money stays in the platform balance and is paid out later by the payout job.
    const paymentIntentData: Stripe.Checkout.SessionCreateParams.PaymentIntentData =
      {};
    if (payoutType === 'connect') {
      if (!provider.stripeConnectAccountId) {
        return {
          status: HttpStatus.BAD_REQUEST,
          error: 'Provider payout setup incomplete',
        };
      }
      if (!this.holdConnectFunds) {
        // Instant split at payment time (original behaviour)
        paymentIntentData.application_fee_amount = platformFeeAmount;
        paymentIntentData.transfer_data = {
          destination: provider.stripeConnectAccountId,
        };
      }
      // else: the full amount stays on the platform; releaseHeldConnectPayments()
      // transfers the provider's share after the hold period.
    } else if (!provider.stripeRecipientAccountId) {
      return {
        status: HttpStatus.BAD_REQUEST,
        error: 'Provider payout setup incomplete',
      };
    }

    const metadata = {
      type: 'service',
      service_id: createCheckoutDto.serviceId,
      user_id: createCheckoutDto.userId,
      service_name: productName,
      amount_gross: amountInCents.toString(),
      provider_amount: providerAmount.toString(),
      platform_fee_amount: platformFeeAmount.toString(),
      payout_type: payoutType,
      funds_held:
        payoutType === 'global_payouts' || this.holdConnectFunds
          ? 'true'
          : 'false',
    };

    const lineItems = [
      {
        price_data: {
          currency: 'usd',
          product_data: {
            name: productName,
            description: productTagline,
            images: [`${this.r2BaseUrl}/${productImage}`],
          },
          unit_amount: amountInCents,
        },
        quantity: 1,
      },
    ];

    if (createCheckoutDto.mode === 'embedded') {
      const session = await this.stripe.checkout.sessions.create({
        ui_mode: 'embedded',
        payment_method_types: ['card'],
        line_items: lineItems,
        mode: 'payment',
        return_url: `${this.baseUrl}/payment-processing?session_id={CHECKOUT_SESSION_ID}`,
        customer: stripeCustomerId,
        saved_payment_method_options: {
          payment_method_save: 'enabled',
        },
        payment_intent_data: paymentIntentData,
        metadata,
      });

      return {
        status: HttpStatus.OK,
        data: {
          clientSecret: session.client_secret,
          session: session,
        },
      };
    } else if (createCheckoutDto.mode === 'hosted') {
      // NOTE: the original hosted flow had no split or fee. It now uses the same
      // split logic as embedded. Remove payment_intent_data/metadata here if you
      // intentionally want the old behaviour.
      const session = await this.stripe.checkout.sessions.create({
        ui_mode: 'hosted',
        payment_method_types: ['card'],
        line_items: lineItems,
        mode: 'payment',
        success_url: `${this.baseUrl}/ios/payment-success?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${this.baseUrl}/ios/payment-cancel`,
        customer: stripeCustomerId,
        saved_payment_method_options: {
          payment_method_save: 'enabled',
        },
        payment_intent_data: paymentIntentData,
        metadata,
      });

      return {
        status: HttpStatus.OK,
        data: {
          clientSecret: session.client_secret,
          session: session,
        },
      };
    }

    return { status: HttpStatus.BAD_REQUEST, error: 'Invalid mode' };
  }

  async sessionStatus(sessionStatus: { sessionId: string }) {
    const session = await this.stripe.checkout.sessions.retrieve(
      sessionStatus.sessionId,
    );

    const serviceId = session.metadata?.service_id ?? null;
    const userId = session.metadata?.user_id ?? null;
    const serviceName = session.metadata?.service_name ?? null;

    switch (session.payment_status) {
      case 'paid': {
        const enrollData: EnrollUserDto = {
          serviceId: serviceId || '',
          userId: userId || '',
        };

        const user = await this.userRepo.findOneById(enrollData.userId);
        if (!user) {
          throw new BadRequestException('User not found');
        }

        if (enrollData.serviceId) {
          const service = await this.serviceRepo.getServiceById({
            id: enrollData.serviceId,
          });

          if (!service) {
            throw new BadRequestException('Service not found');
          }

          const provider = await this.userRepo.findOneById(service.providerId);

          if (!provider) {
            throw new BadRequestException('Provider not found');
          }

          await this.emailService.sendEmailUserBookConfirmation({
            name: user.name,
            email: user.email,
            service_name: service.title,
            order_id: service.id,
            amount: service.price,
            date: '',
            link: 'https://ummahconnect.online/my-purchases',
          });

          await this.emailService.sendEmailProviderBookConfirmation({
            provider_name: provider.name,
            email: provider.email,
            service_name: service.title,
            order_id: service.id,
            link: 'https://admin.ummahconnect.online/admin/orders',
          });
        }

        break;
      }

      case 'unpaid':
        return {
          status: HttpStatus.BAD_REQUEST,
          error: 'Payment is unpaid',
        };

      default:
        console.log(
          `Unhandled session payment status: ${session.payment_status}`,
        );
        return {
          status: HttpStatus.BAD_REQUEST,
          error: `Unhandled session payment status ${session.payment_status}`,
        };
    }

    const response: GetSessionStatusResponseDto = {
      status: session.status || null,
      metadata: {
        service_id: serviceId || null,
        user_id: userId || null,
        service_name: serviceName || null,
      },
    };

    return response;
  }

  async createPaymentIntent(createPaymentIntentDto: CreateCheckoutDto) {
    const user: UserEntity = await this.userRepo.findOneById(
      createPaymentIntentDto.userId,
    );

    const stripeCustomerId = user.stripeCustomerId;
    if (!stripeCustomerId) {
      return {
        status: HttpStatus.BAD_REQUEST,
        error: 'User does not have a Stripe customer ID',
      };
    }

    const service = await this.handlePurchaseType(createPaymentIntentDto);

    const price = this.calculatePrice(service);

    // NOTE: this mobile flow still has no provider split. Apply the same
    // connect / global_payouts logic as createCheckout if it is used for services.
    const paymentIntent = await this.stripe.paymentIntents.create({
      amount: Math.round(price * 100),
      currency: 'usd',
      customer: stripeCustomerId,
      payment_method_types: ['card'],
      metadata: {
        service_id: service.id,
        user_id: user.id,
        service_name: service.title,
        purchaseType: PurchaseType.SINGLE,
      },
    });

    return paymentIntent;
  }

  async handlePurchaseType(createCheckoutDto: CreateCheckoutDto): Promise<any> {
    let result:
      | AbstractServiceEntity
      | AbstractProfessionCategoryEntity
      | null = null;

    const { purchaseType, serviceId, categoryId, priceId } = createCheckoutDto;

    switch (purchaseType) {
      case PurchaseType.SINGLE:
        if (serviceId) {
          result = await this.serviceRepo.getServiceById({ id: serviceId });
        }
        break;

      case PurchaseType.CATEGORY:
        if (categoryId && priceId) {
          result = await this.professionRepo.findOne({ id: categoryId });
        }
        break;

      case PurchaseType.UNLIMITED:
        if (priceId) {
          return;
        }
        break;

      default:
        return {
          status: HttpStatus.BAD_REQUEST,
          error: 'Invalid PurchaseType or missing required fields',
        };
    }

    if (!result) {
      return {
        status: HttpStatus.BAD_REQUEST,
        error: 'Data not found or invalid input',
      };
    }

    return result;
  }

  private calculatePrice(service: AbstractServiceEntity): number {
    let price = service.price;
    if (service.discountEnabled && service.discount > 0) {
      price -= (price / 100) * service.discount;
    }
    return price;
  }

  // ---------------------------------------------------------------------------
  // Webhooks (v1: payments)
  // ---------------------------------------------------------------------------

  async stripeWebhook({
    rawBody,
    signature,
  }: {
    rawBody: Buffer | undefined;
    signature: string;
  }) {
    let event: Stripe.Event;

    try {
      event = Stripe.webhooks.constructEvent(
        rawBody as Buffer,
        signature,
        this.webhookSecret,
      );
    } catch (err) {
      console.error(err);
      throw new BadRequestException(`Webhook Error: ${err.message}`);
    }

    switch (event.type) {
      case 'charge.succeeded': {
        const charge = event.data.object as Stripe.Charge;
        const payment_method_details =
          charge.payment_method_details as Stripe.Charge.PaymentMethodDetails;

        const upsertPaymentDto: UpsertPaymentDto = {
          chargeId: charge.id,
          amount: charge.amount,
          paymentIntent: charge.payment_intent as string,
          paymentMethod: charge.payment_method as string,
          last4: payment_method_details.card?.last4 as string,
          receiptUrl: charge.receipt_url as string,
          status: charge.status,
        };

        const upsertPayment =
          await this.paymentService.upsertPayment(upsertPaymentDto);

        if (
          upsertPayment.status === HttpStatus.OK ||
          upsertPayment.status === HttpStatus.CREATED
        ) {
          console.log('Payment upserted (charge.succeeded)');
        } else {
          console.error('Payment upsert failed (charge.succeeded)');
        }

        break;
      }

      case 'checkout.session.completed': {
        const session = event.data.object as Stripe.Checkout.Session;
        const payment_intent = session.payment_intent as string;
        const metadata = session.metadata;

        const amountGross = Number(
          metadata?.amount_gross || session.amount_total,
        );
        const providerAmount = Number(metadata?.provider_amount);
        const platformFeeAmount = Number(metadata?.platform_fee_amount);

        const upsertPaymentDto: UpsertPaymentDto = {
          userId: metadata?.user_id,
          serviceId: metadata?.service_id,
          serviceName: metadata?.service_name,
          paymentIntent: payment_intent,
          amount_gross: amountGross,
          provider_amount: providerAmount,
          platform_fee_amount: platformFeeAmount,
          // Global Payouts providers are paid later by the payout job
          ...(metadata?.funds_held === 'true' ||
          metadata?.payout_type === 'global_payouts'
            ? { providerTransferStatus: 'pending_payout' as const }
            : {}),
        };

        const upsertPayment =
          await this.paymentService.upsertPayment(upsertPaymentDto);

        if (
          upsertPayment.status === HttpStatus.OK ||
          upsertPayment.status === HttpStatus.CREATED
        ) {
          console.log('Payment upserted (checkout.session.completed)');
        } else {
          console.error('Payment upsert failed (checkout.session.completed)');
        }

        break;
      }

      // !Only for the mobile app payments
      case 'payment_intent.succeeded': {
        const paymentIntent = event.data.object as Stripe.PaymentIntent;
        const charge = event.data.object as unknown as Stripe.Charge;

        const metadata = paymentIntent.metadata;

        if (
          !metadata?.user_id ||
          !metadata?.service_id ||
          !metadata?.service_name
        ) {
          console.error(
            'Required metadata is missing, skipping payment upsert.',
          );
          break;
        }

        const upsertPaymentDto: UpsertPaymentDto = {
          paymentIntent: charge.payment_intent as string,
          chargeId: paymentIntent.id,
          userId: metadata.user_id,
          serviceId: metadata.service_id,
          serviceName: metadata.service_name,
          status: 'succeeded',
        };

        const upsertPayment =
          await this.paymentService.upsertPayment(upsertPaymentDto);

        if (
          upsertPayment.status === HttpStatus.OK ||
          upsertPayment.status === HttpStatus.CREATED
        ) {
          console.log('Payment upserted (payment_intent.succeeded)');
        } else {
          console.error('Payment upsert failed (payment_intent.succeeded)');
        }

        break;
      }

      case 'charge.refunded': {
        const charge = event.data.object as Stripe.Charge;
        if (!charge.payment_intent) break;
        const paymentIntentId = charge.payment_intent as string;

        const row: any =
          await this.paymentService.getByPaymentIntent(paymentIntentId);
        if (!row) break;

        if (charge.refunded) {
          // Fully refunded: the payout jobs skip anything that is not 'succeeded'
          await this.paymentService.upsertPayment({
            paymentIntent: paymentIntentId,
            status: 'refunded',
          });
        } else if (
          row.providerTransferStatus === 'pending_payout' &&
          row.amount_gross
        ) {
          // Partly refunded while still held: the provider is paid their share
          // of what is left. Always computed from the original amounts, so
          // several partial refunds stay correct.
          const original = row.amount_gross - (row.platform_fee_amount ?? 0);
          const remaining =
            (charge.amount - charge.amount_refunded) / charge.amount;
          await this.paymentService.upsertPayment({
            paymentIntent: paymentIntentId,
            provider_amount: Math.round(original * remaining),
          });
        }

        if (
          ['payout_processing', 'paid'].includes(row.providerTransferStatus)
        ) {
          // Provider was already paid by bank transfer: needs manual follow-up
          console.error(
            'REFUND AFTER PAYOUT - manual action needed',
            paymentIntentId,
            row.id,
          );
        }
        break;
      }

      case 'transfer.created': {
        const transfer = event.data.object as Stripe.Transfer;
        // Transfers made by the release job update their own payment row
        if (transfer.metadata?.payment_id) break;
        const sourceTransaction = transfer.source_transaction as string | null;

        if (!sourceTransaction) {
          break;
        }

        await this.paymentService.upsertPayment({
          chargeId: sourceTransaction,
          stripeTransferId: transfer.id,
          providerTransferStatus: 'transferred',
          providerTransferredAt: new Date(transfer.created * 1000),
        });

        break;
      }

      default:
        return {
          status: HttpStatus.OK,
        };
    }

    return {
      status: HttpStatus.OK,
    };
  }

  // ---------------------------------------------------------------------------
  // Webhooks (v2: Global Payouts results)
  // Locally: stripe listen --thin-events "*" --forward-thin-to http://localhost:3035/api/stripe/webhook-v2
  // Deployed: create a thin-event destination in the Stripe dashboard.
  // ---------------------------------------------------------------------------

  async stripeV2Webhook({
    rawBody,
    signature,
  }: {
    rawBody: Buffer | undefined;
    signature: string;
  }) {
    if (!this.v2WebhookSecret) {
      throw new BadRequestException(
        'STRIPE_V2_WEBHOOK_SECRET is not configured',
      );
    }

    // Newer SDKs name this parseEventNotification, older ones parseThinEvent.
    const parse =
      (this.stripe as any).parseEventNotification ??
      (this.stripe as any).parseThinEvent;
    if (!parse) {
      throw new BadRequestException(
        'Installed stripe package cannot parse thin events. Please upgrade it.',
      );
    }

    let event: any;
    try {
      event = parse.call(
        this.stripe,
        rawBody as Buffer,
        signature,
        this.v2WebhookSecret,
      );
    } catch (err) {
      console.error(err);
      throw new BadRequestException(`Webhook Error: ${err.message}`);
    }

    const payoutIntentId: string | undefined = event.related_object?.id;
    if (!payoutIntentId) return { status: HttpStatus.OK };

    switch (event.type) {
      case 'v2.money_management.payout_intent.posted':
        await this.paymentService.markBatchByPayoutIntent(
          payoutIntentId,
          'paid',
        );
        break;

      case 'v2.money_management.payout_intent.canceled':
        // Stripe won't send it: release the rows so the next run pays them
        await this.paymentService.markBatchByPayoutIntent(
          payoutIntentId,
          'pending_payout',
        );
        break;

      case 'v2.money_management.payout_intent.requires_action': {
        const intent: any = await this.stripeV2(
          'GET',
          `/v2/money_management/payout_intents/${payoutIntentId}`,
        );
        // Only failures need handling here; confirmation is done in the payout job.
        if (intent?.next_action?.type === 'handle_failure') {
          console.error('Payout failed', payoutIntentId, intent.next_action);
          await this.paymentService.markBatchByPayoutIntent(
            payoutIntentId,
            'payout_failed',
          );
        }
        break;
      }

      default:
        break;
    }

    return { status: HttpStatus.OK };
  }

  // ---------------------------------------------------------------------------
  // Scheduled payouts for Global Payouts providers
  // Requires @nestjs/schedule (ScheduleModule.forRoot()). Set
  // ENABLE_PAYOUT_CRON=true on ONE instance only, to avoid double payouts.
  // ---------------------------------------------------------------------------

  // ---------------------------------------------------------------------------
  // Held payments for Connect providers (UK / US)
  // Only used when CONNECT_HOLD_ENABLED=true. Runs daily: after the hold period,
  // the provider's share is transferred to their Stripe account.
  // Hold days: CONNECT_HOLD_DAYS, falling back to PAYOUT_HOLD_DAYS (default 7).
  // ---------------------------------------------------------------------------

  @Cron('0 9 * * *') // every day 09:00 server time
  async releaseHeldConnectPayments() {
    if (this.configService.get<string>('ENABLE_PAYOUT_CRON') !== 'true') return;
    if (this.releaseJobRunning) return;
    this.releaseJobRunning = true;

    try {
      const holdDays = Number(
        this.configService.get(
          'CONNECT_HOLD_DAYS',
          this.configService.get('PAYOUT_HOLD_DAYS', 7),
        ),
      );

      const pending =
        await this.paymentService.findPendingProviderPayouts(holdDays);

      for (const row of pending) {
        if (!row.serviceId || !row.chargeId || !row.provider_amount) continue;

        const service = await this.serviceRepo.getServiceById({
          id: row.serviceId,
        });
        if (!service) continue;

        const provider: any = await this.userRepo.findOneById(
          service.providerId,
        );

        // Global Payouts providers are handled by runProviderPayouts().
        if (!provider?.stripeConnectAccountId) continue;

        const batchId = randomUUID();
        const claimed = await this.paymentService.markBatch(
          [row.id],
          batchId,
          'payout_processing',
        );
        if (claimed !== 1) continue;

        try {
          /*
           * IMPORTANT: checkout is presented in USD, but a UK Stripe account can
           * settle that charge into GBP. When source_transaction is supplied,
           * Stripe requires the Transfer currency to match the source charge's
           * balance-transaction currency.
           *
           * Example:
           *   Customer pays:            $100.00
           *   Provider share in DB:      $90.00
           *   Stripe settles charge:      £74.50
           *   Provider transfer:          £67.05 (90% of £74.50)
           */
          const charge = await this.stripe.charges.retrieve(row.chargeId, {
            expand: ['balance_transaction'],
          });

          const balanceTransaction = charge.balance_transaction;
          if (
            !balanceTransaction ||
            typeof balanceTransaction === 'string' ||
            balanceTransaction.object !== 'balance_transaction'
          ) {
            throw new Error(
              `Balance transaction was not expanded for charge ${row.chargeId}`,
            );
          }

          if (!charge.amount || charge.amount <= 0) {
            throw new Error(`Invalid source charge amount for ${row.chargeId}`);
          }

          // row.provider_amount is stored in the checkout/presentment currency.
          // Use it only to determine the provider's percentage of the original
          // charge. Apply that percentage to Stripe's actual settlement amount.
          const providerRatio = row.provider_amount / charge.amount;

          if (providerRatio <= 0 || providerRatio > 1) {
            throw new Error(
              `Invalid provider ratio for payment ${row.id}: ${providerRatio}`,
            );
          }

          const settlementProviderAmount = Math.round(
            balanceTransaction.amount * providerRatio,
          );

          if (settlementProviderAmount <= 0) {
            throw new Error(
              `Calculated Connect transfer amount is invalid for payment ${row.id}`,
            );
          }

          console.log('Releasing held Connect payment', {
            paymentId: row.id,
            chargeId: row.chargeId,
            checkoutAmount: charge.amount,
            checkoutCurrency: charge.currency,
            settlementAmount: balanceTransaction.amount,
            settlementCurrency: balanceTransaction.currency,
            providerAmountAtCheckout: row.provider_amount,
            providerRatio,
            transferAmount: settlementProviderAmount,
          });

          const transfer = await this.stripe.transfers.create(
            {
              amount: settlementProviderAmount,
              currency: balanceTransaction.currency,
              destination: provider.stripeConnectAccountId,
              source_transaction: row.chargeId,
              metadata: {
                payment_id: row.id,
                checkout_currency: charge.currency,
                settlement_currency: balanceTransaction.currency,
                checkout_provider_amount: String(row.provider_amount),
              },
            },
            {
              // Version the key because the old implementation attempted a
              // different currency/amount for the same payment.
              idempotencyKey: `release-v2-${row.id}`,
            },
          );

          await this.paymentService.markTransferred(row.id, transfer.id);
        } catch (err) {
          console.error('Release failed, will retry next run', row.id, err);

          await this.paymentService.markBatchByBatchId(
            batchId,
            'pending_payout',
          );
        }
      }
    } finally {
      this.releaseJobRunning = false;
    }
  }

  // ---------------------------------------------------------------------------
  // Admin refund / cancel (full or partial)
  // Takes the provider's share back first when it was already released through
  // Connect, then refunds the customer. Held payments are simply refunded.
  // ---------------------------------------------------------------------------

  async adminRefund(paymentId: string, amountCents?: number) {
    const found: any = await this.paymentService.getPaymentById(paymentId);
    const payment = found?.data;
    if (!payment) throw new BadRequestException('Payment not found');
    if (!payment.paymentIntent) {
      throw new BadRequestException('Payment has no Stripe payment');
    }
    if (payment.status === 'refunded') {
      throw new BadRequestException('Payment is already fully refunded');
    }
    if (payment.providerTransferStatus === 'payout_processing') {
      throw new BadRequestException(
        'A payout that includes this payment is in progress. Try again when it finishes.',
      );
    }

    const gross: number = payment.amount_gross ?? payment.amount;
    const refundAmount = amountCents ?? gross;
    if (!gross || refundAmount <= 0 || refundAmount > gross) {
      throw new BadRequestException('Invalid refund amount');
    }

    const warnings: string[] = [];

    // Old instant-split payments (destination charges) are reversed by the
    // refund itself, so skip the manual reversal for them.
    const pi = await this.stripe.paymentIntents.retrieve(payment.paymentIntent);
    const instantSplit = !!pi.transfer_data?.destination;

    if (instantSplit) {
      warnings.push(
        'Old instant-split payment: the provider share and the commission were reversed by the refund.',
      );
    } else if (
      payment.providerTransferStatus === 'transferred' &&
      payment.stripeTransferId
    ) {
      /*
       * Held Connect transfers can be in the platform settlement currency
       * (for example GBP), even when checkout was in USD. Therefore reversal
       * amounts must be calculated from the actual Stripe Transfer, not from
       * the USD provider_amount stored in our payment row.
       */
      try {
        const transfer = await this.stripe.transfers.retrieve(
          payment.stripeTransferId,
        );

        const refundRatio = refundAmount / gross;
        const requestedReversal = Math.round(transfer.amount * refundRatio);
        const remainingReversible = Math.max(
          0,
          transfer.amount - (transfer.amount_reversed ?? 0),
        );
        const reversalAmount = Math.min(requestedReversal, remainingReversible);

        if (reversalAmount > 0) {
          await this.stripe.transfers.createReversal(payment.stripeTransferId, {
            amount: reversalAmount,
            metadata: { payment_id: payment.id },
          });
        }
      } catch (err) {
        throw new BadRequestException(
          `Could not take the provider's share back (${err.message}). Nothing was refunded.`,
        );
      }
    } else if (payment.providerTransferStatus === 'paid') {
      warnings.push(
        'The provider was already paid by bank transfer. Recover their share manually.',
      );
    }

    await this.stripe.refunds.create({
      payment_intent: payment.paymentIntent,
      ...(amountCents ? { amount: amountCents } : {}),
      ...(instantSplit
        ? { reverse_transfer: true, refund_application_fee: true }
        : {}),
    });

    return { status: HttpStatus.OK, refunded: refundAmount, warnings };
  }

  /** Manual trigger for testing. Refuses to run in production. */
  async runProviderPayoutsManually() {
    if (process.env.NODE_ENV === 'production') {
      throw new BadRequestException('Not available in production');
    }
    await this.releaseHeldConnectPayments();
    await this.runProviderPayouts();
    return { status: 'done' };
  }

  @Cron('0 9 * * 1') // every Monday 09:00 server time
  async runProviderPayouts() {
    if (this.configService.get<string>('ENABLE_PAYOUT_CRON') !== 'true') return;
    if (this.payoutJobRunning) return;
    this.payoutJobRunning = true;

    try {
      const financialAccount = this.configService.getOrThrow<string>(
        'FINANCIAL_ACCOUNT_ID',
      );
      const currency = this.configService.getOrThrow<string>('PAYOUT_CURRENCY');
      const minPayout = Number(
        this.configService.get('MIN_PAYOUT_CENTS', 20000),
      );
      const payoutFee = Number(this.configService.get('PAYOUT_FEE_CENTS', 0));
      const holdDays = Number(this.configService.get('PAYOUT_HOLD_DAYS', 7));

      // Rows: { id, serviceId, provider_amount } for payments awaiting payout
      const pending =
        await this.paymentService.findPendingProviderPayouts(holdDays);

      const byProvider = new Map<
        string,
        { id: string; provider_amount: number }[]
      >();
      for (const row of pending) {
        if (!row.serviceId) continue;
        const service = await this.serviceRepo.getServiceById({
          id: row.serviceId,
        });
        if (!service) continue;
        const list = byProvider.get(service.providerId) ?? [];
        list.push({ id: row.id, provider_amount: row.provider_amount ?? 0 });
        byProvider.set(service.providerId, list);
      }

      for (const [providerId, rows] of byProvider) {
        try {
          const provider: any = await this.userRepo.findOneById(providerId);
          if (!provider?.stripeRecipientAccountId) continue;
          if (this.getProviderPayoutType(provider) !== 'global_payouts')
            continue;

          const gross = rows.reduce((sum, r) => sum + r.provider_amount, 0);
          const net = gross - payoutFee; // remove "- payoutFee" if you absorb the fee
          if (gross < minPayout || net <= 0) continue; // keep accumulating

          const { ready } = await this.getRecipientStatus(
            provider.stripeRecipientAccountId,
            this.toIso(provider.country),
          );
          if (!ready) continue;

          const batchId = randomUUID();
          const claimed = await this.paymentService.markBatch(
            rows.map((r) => r.id),
            batchId,
            'payout_processing',
          );
          if (claimed !== rows.length) {
            // another run took some rows: release ours and skip this provider
            await this.paymentService.markBatchByBatchId(
              batchId,
              'pending_payout',
            );
            continue;
          }

          try {
            const intent: any = await this.stripeV2(
              'POST',
              '/v2/money_management/payout_intents',
              {
                from: { financial_account: financialAccount, currency },
                to: {
                  recipient: provider.stripeRecipientAccountId,
                  // Cross-border wire countries must use the swift network explicitly,
                  // otherwise Stripe looks for a capability that doesn't exist.
                  ...(this.recipientCapability(this.toIso(provider.country)) ===
                  'swift'
                    ? {
                        payout_method_options: {
                          bank_account: { preferred_networks: ['swift'] },
                        },
                      }
                    : {}),
                },
                amount: { value: net, currency },
                description: `Ummah Connect earnings ${batchId}`,
              },
              batchId,
            );

            // UK cross-border payouts require confirmation
            if (
              intent.status === 'requires_action' &&
              intent.next_action?.type === 'confirm'
            ) {
              await this.stripeV2(
                'POST',
                `/v2/money_management/payout_intents/${intent.id}/confirm`,
              );
            }

            await this.paymentService.setBatchPayout(batchId, intent.id);
          } catch (err) {
            console.error(
              'Payout failed, will retry next run',
              providerId,
              err,
            );
            // release the rows so the next run picks them up again
            await this.paymentService.markBatchByBatchId(
              batchId,
              'pending_payout',
            );
          }
        } catch (err) {
          console.error(
            'Payout processing error for provider',
            providerId,
            err,
          );
        }
      }
    } finally {
      this.payoutJobRunning = false;
    }
  }
}
