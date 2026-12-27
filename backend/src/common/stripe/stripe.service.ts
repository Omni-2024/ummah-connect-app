import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  ServiceUnavailableException,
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

export type PayoutType = 'connect' | 'global_payouts' | 'none';

// Checkout/presentment currency only. A UK platform may settle USD charges in GBP.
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
  // Country Specs are a discovery hint, not account-specific Connect approval.
  private countrySpecsCache?: {
    expiresAt: number;
    specs: Map<string, Stripe.CountrySpec>;
  };
  private readonly accountSetupInProgress = new Set<string>();
  private readonly liveStripe: boolean;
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
    // Do not allow live money movement by merely setting NODE_ENV=development.
    this.liveStripe =
      process.env.NODE_ENV === 'production' ||
      /^(sk|rk)_live_/.test(stripeSecret);
    this.baseUrl = this.configService.getOrThrow<string>('APP_BASE_URL');
    this.webhookSecret = this.configService.getOrThrow<string>(
      'STRIPE_WEBHOOK_SECRET',
    );

    // Optional until Global Payouts is configured, so existing Connect flows keep working.
    this.payoutsKey = this.configService.get<string>('STRIPE_PAYOUTS_KEY');
    this.v2WebhookSecret = this.configService.get<string>(
      'STRIPE_V2_WEBHOOK_SECRET',
    );
    if (
      this.payoutsKey &&
      /^(sk|rk)_(test|live)_/.test(stripeSecret) &&
      /^(sk|rk)_(test|live)_/.test(this.payoutsKey) &&
      /^(sk|rk)_live_/.test(stripeSecret) !==
        /^(sk|rk)_live_/.test(this.payoutsKey)
    ) {
      throw new Error(
        'Stripe Payments and Global Payouts keys must use the same mode',
      );
    }
    this.holdConnectFunds =
      this.configService.get<string>('CONNECT_HOLD_ENABLED') === 'true';
  }

  /** "Egypt" -> "EG". Throws if the stored country name isn't recognised. */
  private toIso(countryName: string): string {
    const input = (countryName ?? '').trim();
    const upper = input.toUpperCase();
    const iso =
      countries.isValid(upper) && upper.length === 2
        ? upper
        : countries.getAlpha2Code(input, 'en');
    if (!iso) {
      throw new BadRequestException(`Unknown country: "${countryName}"`);
    }
    return iso;
  }

  getProviderPayoutType(provider: any): PayoutType {
    if (provider.stripeConnectAccountId && provider.stripeRecipientAccountId) {
      throw new ConflictException(
        'Provider has conflicting Stripe payout accounts',
      );
    }
    if (provider.stripeConnectAccountId) return 'connect';
    if (provider.stripeRecipientAccountId) return 'global_payouts';
    return 'none';
  }

  private async connectCountrySupported(iso: string): Promise<boolean> {
    if (
      !this.countrySpecsCache ||
      this.countrySpecsCache.expiresAt <= Date.now()
    ) {
      const specs = new Map<string, Stripe.CountrySpec>();
      for await (const spec of this.stripe.countrySpecs.list({ limit: 100 })) {
        specs.set(spec.id.toUpperCase(), spec);
      }
      this.countrySpecsCache = {
        specs,
        expiresAt: Date.now() + 60 * 60 * 1000,
      };
    }
    const platformCountry = this.toIso(
      this.configService.get<string>('STRIPE_PLATFORM_COUNTRY', 'GB'),
    );
    const platform = this.countrySpecsCache.specs.get(platformCountry);
    if (!platform || !Array.isArray(platform.supported_transfer_countries)) {
      throw new ServiceUnavailableException(
        'Stripe platform country configuration is unavailable',
      );
    }
    return (
      this.countrySpecsCache.specs.has(iso) &&
      (iso === platformCountry ||
        platform.supported_transfer_countries.includes(iso))
    );
  }

  // Only explicit eligibility errors permit switching routes. Invalid email,
  // authentication, permissions, platform rejection, timeouts and unknown
  // errors must NOT be masked as country unavailability.
  private isCountryRejection(err: any): boolean {
    const status = err?.stripeStatus ?? err?.statusCode ?? err?.raw?.statusCode;
    const code = err?.stripeCode ?? err?.code ?? err?.raw?.code;
    return (
      status === 400 &&
      [
        'country_unsupported',
        'cross_border_connected_account_creation_not_allowed',
      ].includes(code)
    );
  }

  private isCapabilityRejection(err: any): boolean {
    const status = err?.stripeStatus ?? err?.statusCode ?? err?.raw?.statusCode;
    const code = err?.stripeCode ?? err?.code ?? err?.raw?.code;
    return (
      status === 400 &&
      [
        'account_capability_not_supported',
        'capability_not_available_in_country',
        'capability_not_available_for_entity_type_in_country',
      ].includes(code)
    );
  }

  private globalPayoutsAllowed(): boolean {
    const live =
      this.liveStripe || /^(sk|rk)_live_/.test(this.payoutsKey ?? '');
    return (
      !live ||
      this.configService.get<string>('GLOBAL_PAYOUTS_LIVE_APPROVED') === 'true'
    );
  }

  private assertGlobalPayoutsAllowed(): void {
    if (!this.payoutsKey) {
      throw new ServiceUnavailableException('Global Payouts is not configured');
    }
    if (!this.globalPayoutsAllowed()) {
      throw new ServiceUnavailableException(
        'Live Global Payouts is not enabled',
      );
    }
  }

  private nonnegativeInteger(value: unknown, name: string): number {
    const parsed = Number(value);
    if (
      value == null ||
      value === '' ||
      !Number.isSafeInteger(parsed) ||
      parsed < 0
    ) {
      throw new Error('Invalid non-negative integer: ' + name);
    }
    return parsed;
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
      const failure: any = new BadRequestException(
        json?.error?.message ?? 'Stripe v2 request failed',
      );
      failure.stripeStatus = res.status;
      failure.stripeCode = json?.error?.code;
      failure.stripeParam = json?.error?.param;
      failure.stripeRequestId = res.headers.get('request-id');
      throw failure;
    }
    return json as T;
  }

  async createCustomer(customerRegisterDto: {
    userId: string;
    name: string;
    email: string;
  }) {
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

  async createConnectedAccount(providerId: string) {
    if (this.accountSetupInProgress.has(providerId)) {
      throw new ConflictException('Payout setup is already in progress');
    }
    this.accountSetupInProgress.add(providerId);
    try {
      const provider: any = await this.userRepo.findOneById(providerId);
      if (!provider) throw new BadRequestException('Provider not found');
      const iso = this.toIso(provider.country);
      const existing = this.getProviderPayoutType(provider);

      if (existing === 'connect') {
        const account = await this.stripe.accounts.retrieve(
          provider.stripeConnectAccountId,
        );
        if (account.country !== iso || !account.capabilities?.transfers) {
          throw new ConflictException(
            'Existing Connect account requires review',
          );
        }
        return {
          status: HttpStatus.OK,
          payoutType: 'connect' as const,
          stripeConnectAccountId: account.id,
        };
      }
      if (existing === 'global_payouts') {
        this.assertGlobalPayoutsAllowed();
        await this.ensureRecipientCapability(
          provider.stripeRecipientAccountId,
          iso,
        );
        return {
          status: HttpStatus.OK,
          payoutType: 'global_payouts' as const,
          recipientAccountId: provider.stripeRecipientAccountId,
        };
      }

      if (await this.connectCountrySupported(iso)) {
        try {
          return await this.createConnectAccount(provider, iso);
        } catch (err) {
          if (!this.isCountryRejection(err) && !this.isCapabilityRejection(err))
            throw err;
          console.warn(
            'Connect eligibility rejected; trying recipient route',
            providerId,
            iso,
          );
        }
      }

      this.assertGlobalPayoutsAllowed();
      const rails = this.recipientRails(iso);
      for (const capability of rails) {
        // Catch a definitive create rejection only, not database errors or
        // errors inspecting an account that was already created.
        let account: any;
        try {
          account = await this.createRecipientAccount(
            provider,
            iso,
            capability,
          );
        } catch (err) {
          if (this.isCountryRejection(err)) break;
          if (!this.isCapabilityRejection(err)) throw err;
          continue;
        }

        // Persist the ID immediately. Any further capability requests use THIS
        // account, never a second recipient object.
        await this.persistPayoutAccount(provider, 'global_payouts', account.id);
        await this.ensureRecipientCapability(account.id, iso, account);
        return {
          status: HttpStatus.OK,
          payoutType: 'global_payouts' as const,
          recipientAccountId: account.id,
        };
      }
      throw new BadRequestException(
        'Payouts are not yet available in your country',
      );
    } finally {
      this.accountSetupInProgress.delete(providerId);
    }
  }

  private recipientRails(iso: string): Array<'swift' | 'local' | 'fps'> {
    // Domestic GBP recipients use FPS. For cross-border recipients, Stripe
    // validates the requested rail. Prefer the existing SWIFT-first behavior.
    const platform = this.toIso(
      this.configService.get<string>('STRIPE_PLATFORM_COUNTRY', 'GB'),
    );
    return iso === 'GB' && platform === 'GB' ? ['fps'] : ['swift', 'local'];
  }

  private async persistPayoutAccount(
    provider: any,
    type: 'connect' | 'global_payouts',
    accountId: string,
  ) {
    if (!accountId) throw new Error('Stripe did not return an account ID');
    const fresh: any = await this.userRepo.findOneById(provider.id);
    if (!fresh) throw new Error('Provider disappeared during account creation');
    const route = this.getProviderPayoutType(fresh);
    const savedId =
      type === 'connect'
        ? fresh.stripeConnectAccountId
        : fresh.stripeRecipientAccountId;
    if (route !== 'none' && (route !== type || savedId !== accountId)) {
      throw new ConflictException(
        'Another payout account already exists; reconcile before retrying',
      );
    }
    if (savedId === accountId) return;
    if (type === 'connect') fresh.stripeConnectAccountId = accountId;
    else fresh.stripeRecipientAccountId = accountId;
    try {
      await this.userRepo.update(fresh);
    } catch (err) {
      console.error(
        'Stripe account created but DB persistence failed; reconcile before retrying',
        {
          providerId: provider.id,
          accountId,
          type,
        },
      );
      throw err;
    }
  }

  /** Stripe Connect (Express) account. */
  private async createConnectAccount(provider: any, iso: string) {
    const account = await this.stripe.accounts.create(
      {
        type: 'express',
        country: iso,
        email: provider.email,
        capabilities: {
          card_payments: { requested: true },
          transfers: { requested: true },
        },
        metadata: { provider_id: provider.id },
      },
      { idempotencyKey: `connect-account-${provider.id}-${iso}` },
    );
    await this.persistPayoutAccount(provider, 'connect', account.id);
    if (!account.capabilities?.transfers) {
      throw new ConflictException(
        'Connect transfer capability requires review',
      );
    }
    return {
      status: HttpStatus.OK,
      payoutType: 'connect' as const,
      stripeConnectAccountId: account.id,
    };
  }

  private async createRecipientAccount(
    provider: any,
    iso: string,
    capability: 'swift' | 'local' | 'fps',
  ) {
    return this.stripeV2<any>(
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
            capabilities: {
              bank_accounts: { [capability]: { requested: true } },
            },
          },
        },
        include: ['identity', 'configuration.recipient', 'requirements'],
      },
      `recipient-account-${provider.id}-${iso}-${capability}`,
    );
  }

  private async retrieveRecipient(accountId: string) {
    return this.stripeV2<any>(
      'GET',
      `/v2/core/accounts/${accountId}?include[0]=configuration.recipient&include[1]=identity&include[2]=requirements`,
    );
  }

  // A restricted or pending capability may simply need KYC/bank details.
  // Only a definite unsupported status/reason permits trying another rail.
  private capabilityUnavailable(cap: any): boolean {
    return (
      cap?.status === 'unsupported' ||
      (Array.isArray(cap?.status_details) &&
        cap.status_details.some((detail: any) =>
          [
            'account_capability_not_supported',
            'capability_not_available_in_country',
            'capability_not_available_for_entity_type_in_country',
          ].includes(detail?.code),
        ))
    );
  }

  private async ensureRecipientCapability(
    accountId: string,
    iso: string,
    created?: any,
  ) {
    let account = created ?? (await this.retrieveRecipient(accountId));
    if (account?.closed || account?.identity?.country?.toUpperCase() !== iso) {
      throw new ConflictException(
        'Recipient account is closed or has a different country',
      );
    }
    const rails = this.recipientRails(iso);
    const existingCaps =
      account?.configuration?.recipient?.capabilities?.bank_accounts;
    if (!existingCaps)
      throw new ServiceUnavailableException(
        'Stripe recipient capabilities unavailable',
      );
    // Keep a previously requested viable rail instead of adding another one.
    if (
      rails.some(
        (rail) =>
          existingCaps[rail] &&
          !this.capabilityUnavailable(existingCaps[rail]) &&
          ['active', 'pending', 'restricted'].includes(
            existingCaps[rail].status,
          ),
      )
    )
      return;
    for (const rail of rails) {
      const caps =
        account?.configuration?.recipient?.capabilities?.bank_accounts;
      if (!caps)
        throw new ServiceUnavailableException(
          'Stripe recipient capabilities unavailable',
        );
      const cap = caps[rail];
      if (
        cap &&
        !this.capabilityUnavailable(cap) &&
        ['active', 'pending', 'restricted'].includes(cap.status)
      ) {
        return; // Onboarding may not be complete. Checkout checks readiness.
      }
      if (cap && this.capabilityUnavailable(cap)) continue;
      // Missing/unrequested capability: add the rail to the existing account.
      try {
        account = await this.stripeV2<any>(
          'POST',
          `/v2/core/accounts/${accountId}`,
          {
            configuration: {
              recipient: {
                capabilities: {
                  bank_accounts: { [rail]: { requested: true } },
                },
              },
            },
            include: ['identity', 'configuration.recipient', 'requirements'],
          },
          `recipient-capability-${accountId}-${rail}`,
        );
      } catch (err) {
        if (this.isCapabilityRejection(err)) continue;
        throw err;
      }
      const updated =
        account?.configuration?.recipient?.capabilities?.bank_accounts?.[rail];
      if (
        updated &&
        !this.capabilityUnavailable(updated) &&
        ['active', 'pending', 'restricted'].includes(updated.status)
      )
        return;
      if (!updated || !this.capabilityUnavailable(updated)) {
        throw new ServiceUnavailableException(
          'Recipient capability requires review',
        );
      }
    }
    throw new BadRequestException(
      'No supported bank payout capability is available for this recipient',
    );
  }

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

    if (type === 'none') {
      return {
        payoutType: type,
        ready: false,
        chargesEnabled: false,
        payoutsEnabled: false,
        reason: 'payout_setup_not_started',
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
      ready: !!(
        account.country === this.toIso(provider.country) &&
        account.capabilities?.transfers === 'active' &&
        account.payouts_enabled &&
        (this.holdConnectFunds || account.charges_enabled)
      ),
      chargesEnabled: account.charges_enabled,
      payoutsEnabled: account.payouts_enabled,
    };
  }

  /** Only active, requested bank-rail capabilities can be used. */
  private async getRecipientStatus(
    recipientAccountId: string,
    iso: string,
  ): Promise<{ ready: boolean; capability?: string }> {
    if (!this.globalPayoutsAllowed()) return { ready: false };
    const acct = await this.retrieveRecipient(recipientAccountId);
    if (acct?.closed || acct?.identity?.country?.toUpperCase() !== iso) {
      return { ready: false };
    }
    const caps =
      acct?.configuration?.recipient?.capabilities?.bank_accounts ?? {};
    const capability = this.recipientRails(iso).find(
      (name) => caps[name]?.status === 'active',
    );
    return { ready: !!capability, capability };
  }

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
    if (payoutType === 'none') {
      return {
        status: HttpStatus.BAD_REQUEST,
        error: 'Provider cannot receive payouts yet',
      };
    }

    // An account ID is not proof of onboarding or ability to receive funds.
    if (payoutType === 'global_payouts') this.assertGlobalPayoutsAllowed();
    const payoutStatus = await this.checkConnectedAccountStatus(provider.id);
    if (!payoutStatus.ready) {
      throw new BadRequestException('Provider payout onboarding is incomplete');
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
      provider_id: provider.id,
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

    paymentIntentData.metadata = metadata;

    const lineItems = [
      {
        price_data: {
          currency: CHECKOUT_CURRENCY,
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

  async sessionStatus(sessionStatus: { sessionId: string; actorId?: string }) {
    const session = await this.stripe.checkout.sessions.retrieve(
      sessionStatus.sessionId,
    );

    const serviceId = session.metadata?.service_id ?? null;
    const userId = session.metadata?.user_id ?? null;
    const serviceName = session.metadata?.service_name ?? null;
    if (!sessionStatus.actorId || userId !== sessionStatus.actorId)
      throw new ForbiddenException();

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

    const amount = Math.round(price * 100);
    if (!Number.isSafeInteger(amount) || amount <= 0)
      throw new BadRequestException('Invalid price');
    const metadata: Record<string, string> = {
      service_id: service.id,
      user_id: user.id,
      service_name: service.title,
      purchaseType: String(createPaymentIntentDto.purchaseType),
    };
    const split: Stripe.PaymentIntentCreateParams = {
      amount,
      currency: CHECKOUT_CURRENCY,
      customer: stripeCustomerId,
      payment_method_types: ['card'],
      metadata,
    };
    if (createPaymentIntentDto.purchaseType === PurchaseType.SINGLE) {
      const provider: any = await this.userService.getUser(service.providerId);
      const payoutType = this.getProviderPayoutType(provider);
      if (
        payoutType === 'none' ||
        !(await this.checkConnectedAccountStatus(provider.id)).ready
      )
        throw new BadRequestException('Provider payout setup incomplete');
      if (payoutType === 'global_payouts') this.assertGlobalPayoutsAllowed();
      const fee = Math.round(amount * this.commissionPercentage);
      Object.assign(metadata, {
        type: 'service',
        provider_id: provider.id,
        payout_type: payoutType,
        funds_held: String(
          payoutType === 'global_payouts' || this.holdConnectFunds,
        ),
        amount_gross: String(amount),
        provider_amount: String(amount - fee),
        platform_fee_amount: String(fee),
      });
      if (payoutType === 'connect' && !this.holdConnectFunds) {
        split.application_fee_amount = fee;
        split.transfer_data = { destination: provider.stripeConnectAccountId };
      }
    }
    const paymentIntent = await this.stripe.paymentIntents.create(split);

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
        const piId =
          typeof charge.payment_intent === 'string'
            ? charge.payment_intent
            : charge.payment_intent?.id;
        if (!piId || !charge.paid || !charge.captured) break;
        const pi = await this.stripe.paymentIntents.retrieve(piId);
        if (pi.status !== 'succeeded') break;
        await this.persistSuccessfulPayment(
          pi,
          charge,
          pi.metadata,
          new Date(event.created * 1000),
        );
        break;
      }
      case 'payment_intent.succeeded': {
        const pi = event.data.object as Stripe.PaymentIntent;
        const chargeId =
          typeof pi.latest_charge === 'string'
            ? pi.latest_charge
            : pi.latest_charge?.id;
        if (!chargeId) throw new Error('Successful intent missing charge');
        const charge = await this.stripe.charges.retrieve(chargeId);
        await this.persistSuccessfulPayment(
          pi,
          charge,
          pi.metadata,
          new Date(event.created * 1000),
        );
        break;
      }
      case 'checkout.session.completed': {
        const session = event.data.object as Stripe.Checkout.Session;
        const piId =
          typeof session.payment_intent === 'string'
            ? session.payment_intent
            : session.payment_intent?.id;
        if (!piId || session.payment_status !== 'paid') break;
        const pi = await this.stripe.paymentIntents.retrieve(piId);
        const chargeId =
          typeof pi.latest_charge === 'string'
            ? pi.latest_charge
            : pi.latest_charge?.id;
        if (!chargeId) throw new Error('Checkout missing successful charge');
        const charge = await this.stripe.charges.retrieve(chargeId);
        // Checkout-only metadata is supported for older sessions. Charge creation
        // is a fallback for automatically captured card checkout, not updatedAt.
        await this.persistSuccessfulPayment(
          pi,
          charge,
          { ...session.metadata, ...pi.metadata },
          new Date(charge.created * 1000),
        );
        break;
      }
      case 'charge.refunded':
      case 'refund.created':
      case 'refund.updated':
      case 'refund.failed': {
        const object = event.data.object as Stripe.Charge | Stripe.Refund;
        const piId =
          typeof object.payment_intent === 'string'
            ? object.payment_intent
            : object.payment_intent?.id;
        if (!piId) break;
        const refund = event.type.startsWith('refund.')
          ? (object as Stripe.Refund)
          : undefined;
        await this.syncRefunds(
          piId,
          refund?.status === 'succeeded'
            ? new Date(event.created * 1000)
            : undefined,
          refund?.id,
        );
        break;
      }
      case 'transfer.created': {
        const transfer = event.data.object as Stripe.Transfer;
        const sourceId =
          typeof transfer.source_transaction === 'string'
            ? transfer.source_transaction
            : transfer.source_transaction?.id;
        if (!sourceId) break;
        const row = await this.paymentService.getByCharge(sourceId);
        if (!row) {
          // Destination transfer can precede payment webhook. Retry only relevant charges.
          const charge = await this.stripe.charges.retrieve(sourceId);
          if (charge.payment_intent)
            throw new Error('Payment not yet persisted; retry transfer');
          break;
        }
        if (
          transfer.metadata?.payment_id &&
          transfer.metadata.payment_id !== row.id
        )
          throw new Error('Transfer metadata does not match payment');
        const service =
          row.serviceId &&
          (await this.serviceRepo.getServiceById({ id: row.serviceId }));
        const owner =
          row.providerIdAtPurchase ?? (service && service.providerId);
        const provider: any = owner && (await this.userRepo.findOneById(owner));
        const destination =
          typeof transfer.destination === 'string'
            ? transfer.destination
            : transfer.destination?.id;
        if (!provider || destination !== provider.stripeConnectAccountId)
          throw new Error('Transfer destination needs reconciliation');
        await this.paymentService.markTransferred(
          row.id,
          transfer.id,
          new Date(transfer.created * 1000),
          transfer.amount,
          transfer.currency,
        );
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

  private async persistSuccessfulPayment(
    pi: Stripe.PaymentIntent,
    charge: Stripe.Charge,
    metadata: Stripe.Metadata,
    paidAt: Date,
  ) {
    if (
      pi.status !== 'succeeded' ||
      !charge.paid ||
      !charge.captured ||
      charge.status !== 'succeeded'
    )
      return;
    const data: UpsertPaymentDto = {
      paymentIntent: pi.id,
      chargeId: charge.id,
      status: 'succeeded',
      amount: charge.amount,
      currency: charge.currency,
      customerPaidAt: paidAt,

      paymentMethod: charge.payment_method ?? undefined,

      last4: charge.payment_method_details?.card?.last4 ?? undefined,

      receiptUrl: charge.receipt_url ?? undefined,
      userId: metadata.user_id,
      serviceId: metadata.service_id,
      serviceName: metadata.service_name,
    };
    const gross = Number(metadata.amount_gross);
    const providerAmount = Number(metadata.provider_amount);
    const fee = Number(metadata.platform_fee_amount);
    const route = metadata.payout_type;
    if (route === 'connect' || route === 'global_payouts') {
      if (
        ![gross, providerAmount, fee].every(Number.isSafeInteger) ||
        gross !== charge.amount ||
        gross <= 0 ||
        fee < 0 ||
        providerAmount < 0 ||
        providerAmount + fee !== gross
      )
        throw new Error('Invalid checkout accounting metadata');
      const providerId = metadata.provider_id;
      // Legacy sessions without owner snapshot are not automatically released.
      // A service may have been reassigned since checkout.

      const hold = this.nonnegativeInteger(
        route === 'connect'
          ? this.configService.get(
              'CONNECT_HOLD_DAYS',
              this.configService.get('PAYOUT_HOLD_DAYS', 7),
            )
          : this.configService.get('PAYOUT_HOLD_DAYS', 7),
        'hold days',
      );
      const refundDays = this.nonnegativeInteger(
        this.configService.get('REFUND_WINDOW_DAYS', 7),
        'REFUND_WINDOW_DAYS',
      );
      const held = metadata.funds_held === 'true' || route === 'global_payouts';
      Object.assign(data, {
        amount_gross: gross,
        provider_amount: providerAmount,
        platform_fee_amount: fee,
        payoutType: route,
        ...(providerId ? { providerIdAtPurchase: providerId } : {}),
        payoutEligibleAt: new Date(
          paidAt.getTime() + (held ? hold : 0) * 86400000,
        ),
        refundEligibleUntil: new Date(paidAt.getTime() + refundDays * 86400000),
        providerTransferStatus: held ? 'pending_payout' : 'pending',
        ...(!providerId ? { reviewRequired: true } : {}),
      });
    }
    const result = await this.paymentService.upsertPayment(data);
    if (result.status !== HttpStatus.OK && result.status !== HttpStatus.CREATED)
      throw new Error('Payment persistence failed; retry webhook');
    // A refund may have occurred before the first success event arrived.
    if (charge.amount_refunded || charge.refunded)
      await this.syncRefunds(pi.id);
  }

  private async syncRefunds(
    piId: string,
    confirmedAt?: Date,
    confirmedRefundId?: string,
    expectedRefundId?: string,
  ) {
    await this.paymentService.reconcileRefunds(piId, async (row) => {
      let refunded = 0,
        pending = 0,
        failed = false,
        confirmed = false,
        foundExpected = !expectedRefundId;
      for await (const refund of this.stripe.refunds.list({
        payment_intent: piId,
        limit: 100,
      })) {
        if (refund.id === expectedRefundId) foundExpected = true;
        if (refund.status === 'succeeded') {
          refunded += refund.amount;
          if (refund.id === confirmedRefundId) confirmed = true;
        } else if (refund.status === 'failed' || refund.status === 'canceled')
          failed = true;
        else pending += refund.amount; // pending, requires_action, unknown: fail closed
      }
      if (!foundExpected)
        throw new Error(
          'Submitted refund not yet visible; keep claim for reconciliation',
        );
      const gross = row.amount_gross ?? row.amount ?? 0;
      if (gross <= 0 || refunded + pending > gross)
        throw new Error('Refund amounts require reconciliation');
      const status = pending
        ? 'processing'
        : refunded === gross
          ? 'refunded'
          : refunded > 0
            ? 'partially_refunded'
            : failed
              ? 'failed'
              : 'none';
      const patch: any = {
        refundedAmount: refunded,
        pendingRefundAmount: pending,
        refundStatus: status,
        status: refunded === gross ? 'refunded' : 'succeeded',
      };
      if (
        confirmed &&
        confirmedAt &&
        (!row.refundedAt || confirmedAt > row.refundedAt)
      )
        patch.refundedAt = confirmedAt;
      if (
        row.providerTransferStatus === 'pending_payout' &&
        row.amount_gross &&
        row.platform_fee_amount != null
      )
        patch.provider_amount = Math.round(
          ((row.amount_gross - row.platform_fee_amount) * (gross - refunded)) /
            gross,
        );
      // A failed refund after an external reversal, or dashboard refund after
      // payout/while claiming, requires operator reconciliation.
      if (
        (failed &&
          ['transferred', 'paid'].includes(row.providerTransferStatus)) ||
        ((refunded > row.refundedAmount || pending > row.pendingRefundAmount) &&
          (row.providerTransferStatus === 'payout_processing' ||
            (['transferred', 'paid'].includes(row.providerTransferStatus) &&
              !row.refundOperationId)))
      )
        patch.reviewRequired = true;
      return patch;
    });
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

    if (
      [
        'v2.money_management.payout_intent.posted',
        'v2.money_management.payout_intent.canceled',
        'v2.money_management.payout_intent.requires_action',
      ].includes(event.type)
    ) {
      await this.reconcilePayoutIntent(
        payoutIntentId,
        event.type.endsWith('.posted')
          ? this.parseEventDate(event.created)
          : undefined,
      );
    }

    return { status: HttpStatus.OK };
  }

  private parseEventDate(value: unknown): Date | undefined {
    const d =
      typeof value === 'number'
        ? new Date(value * 1000)
        : typeof value === 'string'
          ? new Date(value)
          : undefined;
    return d && Number.isFinite(d.getTime()) ? d : undefined;
  }

  private async reconcilePayoutIntent(payoutIntentId: string, postedAt?: Date) {
    const intent: any = await this.stripeV2(
      'GET',
      `/v2/money_management/payout_intents/${payoutIntentId}`,
    );
    if (intent.status === 'posted') {
      const confirmedAmount =
        Number.isSafeInteger(intent.amount?.value) &&
        typeof intent.amount?.currency === 'string'
          ? {
              value: intent.amount.value,
              currency: intent.amount.currency.toLowerCase(),
            }
          : undefined;
      await this.paymentService.markBatchByPayoutIntent(
        payoutIntentId,
        'paid',
        postedAt,
        confirmedAmount,
      );
    } else if (
      intent.status === 'canceled' ||
      (intent.status === 'requires_action' &&
        intent.next_action?.type === 'handle_failure')
    ) {
      await this.paymentService.markBatchByPayoutIntent(
        payoutIntentId,
        'payout_failed',
      );
      console.error(
        'Global payout needs review; do not create a replacement automatically',
        payoutIntentId,
      );
    }
    // Pending or confirmation required: keep payout_processing.
    return intent;
  }

  @Cron('0 9 * * *')
  async releaseHeldConnectPayments() {
    if (this.configService.get<string>('ENABLE_PAYOUT_CRON') !== 'true') return;
    if (this.releaseJobRunning) return;
    this.releaseJobRunning = true;
    try {
      const holdDays = this.nonnegativeInteger(
        this.configService.get(
          'CONNECT_HOLD_DAYS',
          this.configService.get('PAYOUT_HOLD_DAYS', 7),
        ),
        'CONNECT_HOLD_DAYS',
      );
      const pending =
        await this.paymentService.findPendingProviderPayouts(holdDays);

      for (const row of pending) {
        if (
          !row.providerIdAtPurchase ||
          !row.chargeId ||
          !row.provider_amount ||
          row.payoutType !== 'connect'
        )
          continue;
        const provider: any = await this.userRepo.findOneById(
          row.providerIdAtPurchase,
        );
        if (
          !provider?.stripeConnectAccountId ||
          this.getProviderPayoutType(provider) !== 'connect'
        )
          continue;

        // Check actual transfer capability and payout readiness before claiming.
        try {
          const account = await this.stripe.accounts.retrieve(
            provider.stripeConnectAccountId,
          );
          if (
            account.country !== this.toIso(provider.country) ||
            account.capabilities?.transfers !== 'active' ||
            !account.payouts_enabled
          )
            continue;
        } catch (err) {
          console.error('Connect readiness check failed', row.id, err);
          continue;
        }

        const batchId = randomUUID();
        const claimed = await this.paymentService.markBatch(
          [row.id],
          batchId,
          'payout_processing',
        );
        if (claimed !== 1) continue;
        let submitted = false;
        try {
          const payment = await this.getClaimedPayment(row.id, row.chargeId);
          const settled = await this.settledShare(
            row.chargeId,
            payment.provider_amount,
            payment,
          );
          console.log('Releasing held Connect payment', {
            paymentId: row.id,
            chargeId: row.chargeId,
            providerAmountAtCheckout: payment.provider_amount,
            transferAmount: settled.amount,
            transferCurrency: settled.currency,
          });

          // Retain the previous audited v2 key; do not include mutable amount
          // or currency in it. Reconcile transfers from older versions first.
          submitted = true;
          const transfer = await this.stripe.transfers.create(
            {
              amount: settled.amount,
              currency: settled.currency,
              destination: provider.stripeConnectAccountId,
              source_transaction: row.chargeId,
              metadata: {
                payment_id: row.id,
                checkout_currency: CHECKOUT_CURRENCY,
                settlement_currency: settled.currency,
                checkout_provider_amount: String(payment.provider_amount),
              },
            },
            { idempotencyKey: `release-v2-${row.id}` },
          );
          await this.paymentService.markTransferred(
            row.id,
            transfer.id,
            new Date(transfer.created * 1000),
            transfer.amount,
            transfer.currency,
          );
        } catch (err) {
          if (!submitted) {
            // No transfer request was attempted. Safe to release our claim.
            await this.paymentService.markBatchByBatchId(
              batchId,
              'pending_payout',
            );
            console.error('Connect release preflight failed', row.id, err);
          } else {
            // Stripe may already have sent the funds. Leave the DB claim intact.
            // transfer.created webhook can reconcile; otherwise inspect Stripe.
            console.error(
              'Connect release requires reconciliation; do not retry blindly',
              {
                paymentId: row.id,
                batchId,
                error: err,
              },
            );
          }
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

  async adminRefund(
    paymentId: string,
    amountCents?: number,
    operationId: string = randomUUID(),
  ) {
    if (!(await this.paymentService.claimRefund(paymentId, operationId)))
      throw new ConflictException(
        'Payment unavailable for refund; verify status or reconcile existing operation',
      );
    let submitted = false;
    try {
      const found: any = await this.paymentService.getPaymentById(paymentId);
      const payment = found?.data;
      if (!payment?.paymentIntent)
        throw new BadRequestException('Payment has no Stripe payment');
      const gross = Number(payment.amount_gross ?? payment.amount);
      const pi = await this.stripe.paymentIntents.retrieve(
        payment.paymentIntent,
      );
      const chargeId =
        typeof pi.latest_charge === 'string'
          ? pi.latest_charge
          : pi.latest_charge?.id;
      if (!chargeId)
        throw new BadRequestException('Payment has no successful charge');
      const charge = await this.stripe.charges.retrieve(chargeId);
      if (
        !charge.paid ||
        !charge.captured ||
        charge.disputed ||
        pi.status !== 'succeeded'
      )
        throw new BadRequestException('Charge is not eligible for refund');
      // Also inspect pending refunds directly, including external Dashboard activity.
      let stripeRefunded = 0;
      for await (const r of this.stripe.refunds.list({
        payment_intent: pi.id,
        limit: 100,
      })) {
        if (r.status === 'succeeded') stripeRefunded += r.amount;
        else if (!['failed', 'canceled'].includes(r.status ?? ''))
          throw new ConflictException('Existing refund in progress');
      }
      if (stripeRefunded !== charge.amount_refunded)
        throw new ConflictException('Refund totals require reconciliation');
      const alreadyRefunded = stripeRefunded;
      const refundable = charge.amount - alreadyRefunded;
      const refundAmount = amountCents ?? refundable;
      if (
        !Number.isSafeInteger(gross) ||
        gross !== charge.amount ||
        !Number.isSafeInteger(refundAmount) ||
        refundAmount <= 0 ||
        refundAmount > refundable
      ) {
        throw new BadRequestException('Invalid refund amount or payment total');
      }
      const refundKey = `refund-${payment.id}-${operationId}`;
      const warnings: string[] = [];

      // Destination charges use Stripe's built-in reversal flags.
      const instantSplit = !!pi.transfer_data?.destination;

      if (instantSplit) {
        warnings.push(
          'Destination charge: refund requests transfer and application-fee reversal.',
        );
      } else if (
        payment.providerTransferStatus === 'transferred' &&
        payment.stripeTransferId
      ) {
        // The transfer may be GBP even though the original charge was USD.
        // Its recorded checkout entitlement also captures refunds before release.
        const transfer = await this.stripe.transfers.retrieve(
          payment.stripeTransferId,
        );
        const originalProvider =
          gross - Number(payment.platform_fee_amount ?? 0);
        const transferredEntitlement = Number(
          transfer.metadata?.checkout_provider_amount ??
            payment.provider_amount,
        );
        if (
          !Number.isSafeInteger(originalProvider) ||
          originalProvider <= 0 ||
          !Number.isSafeInteger(transferredEntitlement) ||
          transferredEntitlement <= 0 ||
          transferredEntitlement > originalProvider
        ) {
          throw new BadRequestException(
            'Transfer entitlement requires manual reconciliation',
          );
        }
        // Infer charge principal still outstanding when this transfer was made.
        // The original data stores only minor-unit provider entitlement, so partial
        // refund rounding can differ by one cent. Full refunds reverse all remaining.
        const grossAtTransfer = Math.round(
          (gross * transferredEntitlement) / originalProvider,
        );
        const refundedBeforeTransfer = gross - grossAtTransfer;
        const targetRefundedAfterTransfer =
          alreadyRefunded + refundAmount - refundedBeforeTransfer;
        if (grossAtTransfer <= 0 || targetRefundedAfterTransfer < 0) {
          throw new BadRequestException(
            'Refund and transfer records require reconciliation',
          );
        }
        const targetReversal =
          refundAmount === refundable
            ? transfer.amount
            : Math.min(
                transfer.amount,
                Math.round(
                  (transfer.amount * targetRefundedAfterTransfer) /
                    grossAtTransfer,
                ),
              );
        const reversal = Math.max(
          0,
          targetReversal - (transfer.amount_reversed ?? 0),
        );
        if (reversal > 0) {
          submitted = true;
          await this.stripe.transfers.createReversal(
            payment.stripeTransferId,
            { amount: reversal, metadata: { payment_id: payment.id } },
            { idempotencyKey: `reverse-${refundKey}` },
          );
        }
      } else if (payment.providerTransferStatus === 'paid') {
        warnings.push(
          'The provider was already paid by bank transfer. Recover their share manually.',
        );
      }

      submitted = true;
      const refund = await this.stripe.refunds.create(
        {
          payment_intent: payment.paymentIntent,
          amount: refundAmount,
          metadata: {
            payment_id: payment.id,
            refund_operation_id: operationId,
          },
          ...(instantSplit
            ? { reverse_transfer: true, refund_application_fee: true }
            : {}),
        },
        { idempotencyKey: refundKey },
      );

      await this.syncRefunds(
        payment.paymentIntent,
        undefined,
        undefined,
        refund.id,
      );
      await this.paymentService.finishRefund(
        paymentId,
        operationId,
        refund.status === 'failed' ||
          refund.status === 'canceled' ||
          payment.providerTransferStatus === 'paid' ||
          (payment.providerTransferStatus === 'transferred' &&
            refund.status !== 'succeeded'),
      );
      return {
        status: HttpStatus.OK,
        refundId: refund.id,
        refundStatus: refund.status,
        requestedAmount: refundAmount,
        warnings,
      };
    } catch (err) {
      if (!submitted)
        await this.paymentService.finishRefund(paymentId, operationId);
      else
        console.error('Refund requires reconciliation; claim retained', {
          paymentId,
          operationId,
          err,
        });
      throw err;
    }
  }

  /**
   * Get a provider share in the charge's real settlement currency.
   * The input is always USD minor units, never GBP minor units.
   */
  private async settledShare(
    chargeId: string,
    providerAmount: number,
    payment?: any,
  ): Promise<{ currency: string; amount: number }> {
    const charge = await this.stripe.charges.retrieve(chargeId, {
      expand: ['balance_transaction'],
    });
    const bt = charge.balance_transaction;
    if (!bt || typeof bt === 'string') {
      throw new Error('Balance transaction not available for ' + chargeId);
    }
    if (
      !charge.paid ||
      !charge.captured ||
      charge.disputed ||
      charge.refunded ||
      charge.currency !== CHECKOUT_CURRENCY ||
      !Number.isSafeInteger(charge.amount) ||
      charge.amount <= 0 ||
      !Number.isSafeInteger(bt.amount) ||
      bt.amount <= 0
    ) {
      throw new Error(
        'Charge is not an eligible captured USD payment: ' + chargeId,
      );
    }
    const piId =
      typeof charge.payment_intent === 'string'
        ? charge.payment_intent
        : charge.payment_intent?.id;
    if (!piId) throw new Error('Missing payment intent');
    for await (const r of this.stripe.refunds.list({
      payment_intent: piId,
      limit: 100,
    })) {
      if (!['succeeded', 'failed', 'canceled'].includes(r.status ?? ''))
        throw new Error('Refund pending; do not release funds');
    }
    const share = this.nonnegativeInteger(providerAmount, 'provider_amount');
    if (share <= 0 || share > charge.amount - charge.amount_refunded) {
      throw new Error('Provider amount is invalid after refunds: ' + chargeId);
    }
    // Check refund webhook state against Stripe before moving money.
    if (charge.amount_refunded > 0) {
      const gross = this.nonnegativeInteger(
        payment?.amount_gross,
        'amount_gross',
      );
      const fee = this.nonnegativeInteger(
        payment?.platform_fee_amount,
        'platform_fee_amount',
      );
      if (
        gross !== charge.amount ||
        fee > gross ||
        share !==
          Math.round(((gross - fee) * (gross - charge.amount_refunded)) / gross)
      ) {
        throw new Error(
          'Refund has not been reconciled with the provider payable: ' +
            chargeId,
        );
      }
    }
    const amount = Math.round((bt.amount * share) / charge.amount);
    if (!Number.isSafeInteger(amount) || amount <= 0 || amount > bt.amount) {
      throw new Error('Invalid settled provider amount: ' + chargeId);
    }
    return { currency: bt.currency, amount };
  }

  private async getClaimedPayment(id: string, expectedChargeId: string) {
    const found: any = await this.paymentService.getPaymentById(id);
    const payment = found?.data;
    if (
      !payment ||
      payment.status !== 'succeeded' ||
      payment.providerTransferStatus !== 'payout_processing' ||
      payment.chargeId !== expectedChargeId ||
      payment.refundOperationId ||
      payment.pendingRefundAmount ||
      payment.reviewRequired ||
      payment.stripeTransferId ||
      payment.stripePayoutIntentId ||
      payment.stripePayoutId ||
      payment.payoutIntentId
    ) {
      throw new Error('Payment is no longer eligible for payout: ' + id);
    }
    return payment;
  }

  /** Manual trigger for testing. Refuses to run in production. */
  async runProviderPayoutsManually() {
    if (this.liveStripe || /^(sk|rk)_live_/.test(this.payoutsKey ?? '')) {
      throw new BadRequestException(
        'Not available in production or with live Stripe keys',
      );
    }
    await this.releaseHeldConnectPayments();
    await this.runProviderPayouts();
    return { status: 'done' };
  }

  @Cron('0 9 * * 1') // every Monday 09:00 server time
  async runProviderPayouts() {
    if (this.configService.get<string>('ENABLE_PAYOUT_CRON') !== 'true') return;
    if (
      this.payoutJobRunning ||
      !this.payoutsKey ||
      !this.globalPayoutsAllowed()
    )
      return;
    this.payoutJobRunning = true;

    try {
      const financialAccount = this.configService.getOrThrow<string>(
        'FINANCIAL_ACCOUNT_ID',
      );
      const currency = this.configService
        .getOrThrow<string>('PAYOUT_CURRENCY')
        .trim()
        .toLowerCase();
      if (!/^[a-z]{3}$/.test(currency))
        throw new Error('Invalid PAYOUT_CURRENCY');
      const minPayout = this.nonnegativeInteger(
        this.configService.get('MIN_PAYOUT_CENTS', 20000),
        'MIN_PAYOUT_CENTS',
      );
      const payoutFee = this.nonnegativeInteger(
        this.configService.get('PAYOUT_FEE_CENTS', 0),
        'PAYOUT_FEE_CENTS',
      );
      const holdDays = this.nonnegativeInteger(
        this.configService.get('PAYOUT_HOLD_DAYS', 7),
        'PAYOUT_HOLD_DAYS',
      );
      const pending =
        await this.paymentService.findPendingProviderPayouts(holdDays);
      const byProvider = new Map<string, { id: string; chargeId: string }[]>();

      for (const row of pending) {
        if (
          !row.providerIdAtPurchase ||
          !row.chargeId ||
          !row.provider_amount ||
          row.payoutType !== 'global_payouts'
        )
          continue;
        const list = byProvider.get(row.providerIdAtPurchase) ?? [];
        list.push({ id: row.id, chargeId: row.chargeId });
        byProvider.set(row.providerIdAtPurchase, list);
      }

      for (const [providerId, rows] of byProvider) {
        try {
          const provider: any = await this.userRepo.findOneById(providerId);
          if (
            !provider?.stripeRecipientAccountId ||
            this.getProviderPayoutType(provider) !== 'global_payouts'
          )
            continue;
          const { ready, capability } = await this.getRecipientStatus(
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
            // No Stripe request made; release only rows claimed by this batch.
            await this.paymentService.markBatchByBatchId(
              batchId,
              'pending_payout',
            );
            continue;
          }

          let submitted = false;
          let intentId: string | undefined;
          try {
            // Validate freshly claimed rows, not the stale initial query.
            let gross = 0;
            const shares: { id: string; amount: number }[] = [];
            for (const row of rows) {
              const payment = await this.getClaimedPayment(
                row.id,
                row.chargeId,
              );
              const settled = await this.settledShare(
                row.chargeId,
                payment.provider_amount,
                payment,
              );
              if (settled.currency !== currency) {
                throw new Error(
                  'Settlement currency differs from PAYOUT_CURRENCY: ' +
                    settled.currency,
                );
              }
              gross += settled.amount;
              shares.push({ id: row.id, amount: settled.amount });
            }
            if (!Number.isSafeInteger(gross))
              throw new Error('Payout total exceeds safe integer range');
            const net = gross - payoutFee;
            if (gross < minPayout || net <= 0) {
              await this.paymentService.markBatchByBatchId(
                batchId,
                'pending_payout',
              );
              continue; // accumulate until the minimum is reached
            }

            // Allocate the batch fee deterministically in settlement minor units.
            let cumulative = 0,
              allocated = 0;
            for (const share of shares) {
              cumulative += share.amount;
              const target = Number(
                (BigInt(cumulative) * BigInt(net)) / BigInt(gross),
              );
              await this.paymentService.recordPlannedPayout(
                share.id,
                batchId,
                target - allocated,
                currency,
              );
              allocated = target;
            }

            // Persisted batch UUID = the idempotency key. Do not generate a
            // replacement after an uncertain request or failed database write.
            submitted = true;
            const intent: any = await this.stripeV2(
              'POST',
              '/v2/money_management/payout_intents',
              {
                from: { financial_account: financialAccount, currency },
                to: {
                  recipient: provider.stripeRecipientAccountId,
                  ...(capability === 'swift' || capability === 'fps'
                    ? {
                        payout_method_options: {
                          bank_account: { preferred_networks: [capability] },
                        },
                      }
                    : {}),
                },
                amount: { value: net, currency },
                // Must be able to find a created intent in Stripe even if the
                // database failed before the intent ID could be persisted.
                description: `Ummah Connect earnings ${batchId}`,
              },
              batchId,
            );
            if (!intent?.id)
              throw new Error('Stripe did not return a payout intent ID');
            const createdId: string = intent.id;
            intentId = createdId;
            // Save ID BEFORE confirming, so webhooks can correlate the payout.
            await this.paymentService.setBatchPayout(batchId, createdId);

            if (
              intent.status === 'requires_action' &&
              intent.next_action?.type === 'confirm'
            ) {
              const live =
                this.liveStripe || /^(sk|rk)_live_/.test(this.payoutsKey ?? '');
              const autoConfirm =
                this.configService.get<string>(
                  'PAYOUT_AUTO_CONFIRM',
                  'false',
                ) === 'true';

              const reviewFields = intent.next_action.confirm?.fields_to_review;
              const fields: unknown[] = Array.isArray(reviewFields)
                ? reviewFields
                : [];
              const cop = fields.includes('recipient_verification');
              const unknownReview =
                (reviewFields != null && !Array.isArray(reviewFields)) ||
                (live && !Array.isArray(reviewFields)) ||
                fields.some(
                  (field) =>
                    typeof field !== 'string' ||
                    ![
                      'estimated_fees',
                      'fx_quote',
                      'recipient_verification',
                    ].includes(field),
                );

              // Live auto-confirm is opt-in. Keep PAYOUT_AUTO_CONFIRM=false
              // until an approved fee/FX review policy is implemented.
              // Never acknowledge a CoP result or unknown review automatically.
              if (!cop && !unknownReview && (!live || autoConfirm)) {
                await this.stripeV2(
                  'POST',
                  `/v2/money_management/payout_intents/${intentId}/confirm`,
                  undefined,
                  `confirm-${batchId}`,
                );
                console.log('Payout confirmed:', intentId);
              } else {
                console.warn(
                  'Payout requires administrator review',
                  intentId,
                  batchId,
                  fields,
                );
              }
            }
            // Covers a webhook arriving before setBatchPayout finishes.
            await this.reconcilePayoutIntent(createdId);
          } catch (err) {
            if (!submitted) {
              await this.paymentService.markBatchByBatchId(
                batchId,
                'pending_payout',
              );
              console.error('Global Payouts preflight failed', providerId, err);
            } else {
              // Keep claimed rows locked, even when the Stripe response is
              // unknown or DB persistence failed. Manually reconcile by
              // intent ID or batch description before any retry.
              console.error(
                'Global payout requires reconciliation; do not resend',
                {
                  providerId,
                  batchId,
                  intentId,
                  error: err,
                },
              );
            }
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
