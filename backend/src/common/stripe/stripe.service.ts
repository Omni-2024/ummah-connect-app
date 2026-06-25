import {
  BadRequestException,
  forwardRef,
  HttpStatus,
  Inject,
  Injectable,
} from '@nestjs/common';

import Stripe from 'stripe';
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
import {ProviderEarningService} from "../../payouts/provider-earnings/provider-earning.service";

@Injectable()
export class StripeService {
  private readonly stripe: Stripe;
  private readonly baseUrl: string;
  private readonly r2BaseUrl: string;
  private readonly webhookSecret: string;
  private readonly commissionPercentage: number;

  constructor(
      private readonly configService: ConfigService,

      @Inject(forwardRef(() => UsersService))
      private readonly userService: UsersService,

      private readonly userRepo: UserRepository,
      private readonly serviceRepo: ServiceRepository,
      private readonly professionRepo: ProfessionRepository,
      private readonly paymentService: PaymentService,
      private readonly emailService: EmailService,
      private readonly providerEarningService: ProviderEarningService,

  ) {
    this.r2BaseUrl =
        this.configService.getOrThrow<string>('R2_PUBLIC_BASE_URL');

    const commissionStr =
        this.configService.getOrThrow<string>('STRIPE_COMMISSION_PERCENTAGE');

    const commissionNum = Number(commissionStr);

    if (
        Number.isNaN(commissionNum) ||
        commissionNum < 0 ||
        commissionNum > 100
    ) {
      throw new Error('Invalid STRIPE_COMMISSION_PERCENTAGE');
    }

    this.commissionPercentage = commissionNum / 100;

    const stripeSecret =
        this.configService.getOrThrow<string>('STRIPE_SECRET');

    this.stripe = new Stripe(stripeSecret);

    this.baseUrl = this.configService.getOrThrow<string>('APP_BASE_URL');

    this.webhookSecret =
        this.configService.getOrThrow<string>('STRIPE_WEBHOOK_SECRET');
  }

  async createCustomer(customerRegisterDto: {
    userId: string;
    name: string;
    email: string;
  }) {
    const user: any = await this.userService.getUser(
        customerRegisterDto.userId,
    );

    if (!user) {
      throw new BadRequestException('User not found');
    }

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

  async createCheckout(createCheckoutDto: {
    userId: string;
    serviceId: string;
    mode: 'embedded' | 'hosted';
    platform?: string;
  }) {
    const user: any = await this.userService.getUser(createCheckoutDto.userId);

    if (!user) {
      return { status: HttpStatus.NOT_FOUND, error: 'User not found' };
    }

    const stripeCustomerId = user.stripeCustomerId;

    if (!stripeCustomerId) {
      return { status: HttpStatus.NOT_FOUND, error: 'Customer not found' };
    }

    const service = await this.serviceRepo.getServiceById({
      id: createCheckoutDto.serviceId,
    });

    if (!service) {
      return { status: HttpStatus.NOT_FOUND, error: 'Service not found' };
    }

    const serviceEntity = service as AbstractServiceEntity;

    const provider = await this.userRepo.findOneById(serviceEntity.providerId);

    if (!provider) {
      return { status: HttpStatus.NOT_FOUND, error: 'Provider not found' };
    }

    const productName = serviceEntity.title;
    const productTagline = serviceEntity.tagline;
    const productImage = serviceEntity.coverImageUrl;

    const finalPrice = this.calculatePrice(serviceEntity);

    const amountInCents = Math.round(finalPrice * 100);
    const platformFeeAmount = Math.round(
        amountInCents * this.commissionPercentage,
    );
    const providerAmount = amountInCents - platformFeeAmount;

    if (amountInCents <= 0) {
      return {
        status: HttpStatus.BAD_REQUEST,
        error: 'Invalid service price',
      };
    }

    /**
     * IMPORTANT:
     * This metadata is the source of truth for payout accounting.
     * Stripe collects the full amount.
     * Wise payout is handled later by your backend/admin/payout service.
     */
    const metadata: Stripe.MetadataParam = {
      type: 'service',
      service_id: createCheckoutDto.serviceId,
      user_id: createCheckoutDto.userId,
      provider_id: serviceEntity.providerId,
      service_name: productName,

      amount_gross: amountInCents.toString(),
      provider_amount: providerAmount.toString(),
      platform_fee_amount: platformFeeAmount.toString(),

      currency: 'usd',
      payout_method: 'WISE',
    };

    const productData: Stripe.Checkout.SessionCreateParams.LineItem.PriceData.ProductData =
        {
          name: productName,
          description: productTagline || undefined,
        };

    if (productImage) {
      productData.images = [`${this.r2BaseUrl}/${productImage}`];
    }

    const lineItems: Stripe.Checkout.SessionCreateParams.LineItem[] = [
      {
        price_data: {
          currency: 'usd',
          product_data: productData,
          unit_amount: amountInCents,
        },
        quantity: 1,
      },
    ];

    const sessionParams: Stripe.Checkout.SessionCreateParams = {
      payment_method_types: ['card'],
      line_items: lineItems,
      mode: 'payment',
      customer: stripeCustomerId,
      metadata,
      saved_payment_method_options: {
        payment_method_save: 'enabled',
      },
    };

    /**
     * No Stripe Connect here.
     * Do NOT add:
     * payment_intent_data.transfer_data.destination
     * payment_intent_data.application_fee_amount
     *
     * Because provider payout will be handled through Wise later.
     */
    if (createCheckoutDto.mode === 'embedded') {
      sessionParams.ui_mode = 'embedded';
      sessionParams.return_url = `${this.baseUrl}/payment-processing?session_id={CHECKOUT_SESSION_ID}`;
    } else if (createCheckoutDto.mode === 'hosted') {
      sessionParams.ui_mode = 'hosted';
      sessionParams.success_url = `${this.baseUrl}/ios/payment-success?session_id={CHECKOUT_SESSION_ID}`;
      sessionParams.cancel_url = `${this.baseUrl}/ios/payment-cancel`;
    } else {
      return { status: HttpStatus.BAD_REQUEST, error: 'Invalid mode' };
    }

    const session = await this.stripe.checkout.sessions.create(sessionParams);

    return {
      status: HttpStatus.OK,
      data: {
        clientSecret: session.client_secret,
        session,
      },
    };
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

          /**
           * WARNING:
           * This can send duplicate emails if frontend calls sessionStatus multiple times.
           * Better long-term solution: move this email/enrollment logic to webhook.
           */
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

    if (!user) {
      return {
        status: HttpStatus.BAD_REQUEST,
        error: 'User not found',
      };
    }

    const stripeCustomerId = user.stripeCustomerId;

    if (!stripeCustomerId) {
      return {
        status: HttpStatus.BAD_REQUEST,
        error: 'User does not have a Stripe customer ID',
      };
    }

    const service = await this.handlePurchaseType(createPaymentIntentDto);

    if (!service || service.status === HttpStatus.BAD_REQUEST) {
      return service;
    }

    const serviceEntity = service as AbstractServiceEntity;

    const finalPrice = this.calculatePrice(serviceEntity);

    const amountInCents = Math.round(finalPrice * 100);
    const platformFeeAmount = Math.round(
        amountInCents * this.commissionPercentage,
    );
    const providerAmount = amountInCents - platformFeeAmount;

    const paymentIntent = await this.stripe.paymentIntents.create({
      amount: amountInCents,
      currency: 'usd',
      customer: stripeCustomerId,
      payment_method_types: ['card'],
      metadata: {
        type: 'service',
        service_id: serviceEntity.id,
        user_id: user.id,
        provider_id: serviceEntity.providerId,
        service_name: serviceEntity.title,

        amount_gross: amountInCents.toString(),
        provider_amount: providerAmount.toString(),
        platform_fee_amount: platformFeeAmount.toString(),

        currency: 'usd',
        payout_method: 'WISE',
        purchaseType: PurchaseType.SINGLE,
      },
    });

    return paymentIntent;
  }

  async handlePurchaseType(createCheckoutDto: CreateCheckoutDto): Promise<any> {
    let result: AbstractServiceEntity | AbstractProfessionCategoryEntity | null =
        null;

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
          return {
            status: HttpStatus.BAD_REQUEST,
            error: 'Unlimited purchase flow is not implemented here',
          };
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
    let price = Number(service.price);

    if (Number.isNaN(price) || price < 0) {
      throw new BadRequestException('Invalid service price');
    }

    if (service.discountEnabled && service.discount > 0) {
      price -= (price / 100) * service.discount;
    }

    return Number(price.toFixed(2));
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

        const paymentMethodDetails =
            charge.payment_method_details as Stripe.Charge.PaymentMethodDetails;

        const upsertPaymentDto = {
          chargeId: charge.id,
          amount: charge.amount,
          paymentIntent: charge.payment_intent as string,
          paymentMethod: charge.payment_method as string,
          last4: paymentMethodDetails?.card?.last4,
          receiptUrl: charge.receipt_url,
          status: charge.status,
        } as UpsertPaymentDto;

        const upsertPayment =
            await this.paymentService.upsertPayment(upsertPaymentDto);

        if (
            upsertPayment.status === HttpStatus.OK ||
            upsertPayment.status === HttpStatus.CREATED
        ) {
          console.log('Payment upserted: charge.succeeded');
        } else {
          console.error('Payment upsert failed: charge.succeeded');
        }

        break;
      }

      case 'checkout.session.completed': {
        const session = event.data.object as Stripe.Checkout.Session;

        if (session.payment_status !== 'paid') {
          console.log(
              `Checkout completed but payment status is ${session.payment_status}`,
          );
          break;
        }

        const paymentIntent = session.payment_intent as string;
        const metadata = session.metadata;

        if (!metadata?.user_id || !metadata?.service_id) {
          console.error(
              'Required metadata missing in checkout.session.completed',
          );
          break;
        }

        const amountGross = Number(
            metadata.amount_gross || session.amount_total || 0,
        );

        const providerAmount = Number(metadata.provider_amount || 0);
        const platformFeeAmount = Number(metadata.platform_fee_amount || 0);

        if (
            Number.isNaN(amountGross) ||
            Number.isNaN(providerAmount) ||
            Number.isNaN(platformFeeAmount)
        ) {
          console.error('Invalid payment amount metadata');
          break;
        }

        const upsertPaymentDto = {
          userId: metadata.user_id,
          serviceId: metadata.service_id,
          serviceName: metadata.service_name,
          providerId: metadata.provider_id,

          paymentIntent,
          amount_gross: amountGross,
          provider_amount: providerAmount,
          platform_fee_amount: platformFeeAmount,

          currency: metadata.currency || session.currency || 'usd',
          payout_method: metadata.payout_method || 'WISE',
          status: 'succeeded',
        } as UpsertPaymentDto;

        const upsertPayment =
            await this.paymentService.upsertPayment(upsertPaymentDto);

        if (
            upsertPayment.status === HttpStatus.OK ||
            upsertPayment.status === HttpStatus.CREATED
        ) {
          if (!metadata.provider_id) {
            console.error('Provider ID missing. Cannot create provider earning.');
            break;
          }

          await this.providerEarningService.createPendingEarning({
            providerId: metadata.provider_id,
            userId: metadata.user_id,
            serviceId: metadata.service_id,
            paymentIntent,
            amountGross,
            providerAmount,
            platformFeeAmount,
            currency: metadata.currency || session.currency || 'usd',
            payoutMethod: metadata.payout_method || 'WISE',
            availableAt: new Date(Date.now() + 14 * 24 * 60 * 60 * 1000),
          });
          console.log('Payment upserted: checkout.session.completed');

          /**
           * NEXT STEP:
           * Create provider earning here.
           *
           * Example:
           *
           * await this.providerEarningService.createPendingEarning({
           *   providerId: metadata.provider_id,
           *   userId: metadata.user_id,
           *   serviceId: metadata.service_id,
           *   paymentIntent,
           *   amountGross,
           *   providerAmount,
           *   platformFeeAmount,
           *   currency: metadata.currency || session.currency || 'usd',
           *   payoutMethod: 'WISE',
           *   status: 'PENDING',
           *   availableAt: new Date(Date.now() + 14 * 24 * 60 * 60 * 1000),
           * });
           *
           * Do not send Wise payout directly inside this webhook yet.
           */
        } else {
          console.error('Payment upsert failed: checkout.session.completed');
        }

        break;
      }

        /**
         * Mobile app payment flow only.
         * Fixed: PaymentIntent is not a Charge.
         */
      case 'payment_intent.succeeded': {
        const paymentIntent = event.data.object as Stripe.PaymentIntent;
        const metadata = paymentIntent.metadata;

        if (!metadata?.user_id || !metadata?.service_id) {
          console.error(
              'Required metadata missing in payment_intent.succeeded',
          );
          break;
        }

        const amountGross = Number(
            metadata.amount_gross || paymentIntent.amount_received || 0,
        );

        const providerAmount = Number(metadata.provider_amount || 0);
        const platformFeeAmount = Number(metadata.platform_fee_amount || 0);

        const upsertPaymentDto = {
          paymentIntent: paymentIntent.id,
          userId: metadata.user_id,
          serviceId: metadata.service_id,
          serviceName: metadata.service_name,
          providerId: metadata.provider_id,

          amount_gross: amountGross,
          provider_amount: providerAmount,
          platform_fee_amount: platformFeeAmount,

          currency: metadata.currency || paymentIntent.currency || 'usd',
          payout_method: metadata.payout_method || 'WISE',
          status: 'succeeded',
        } as UpsertPaymentDto;

        const upsertPayment =
            await this.paymentService.upsertPayment(upsertPaymentDto);

        if (
            upsertPayment.status === HttpStatus.OK ||
            upsertPayment.status === HttpStatus.CREATED
        ) {
          console.log('Payment upserted: payment_intent.succeeded');
        } else {
          console.error('Payment upsert failed: payment_intent.succeeded');
        }

        break;
      }

      default:
        console.log(`Unhandled Stripe event: ${event.type}`);
        break;
    }

    return {
      status: HttpStatus.OK,
    };
  }
}