import { IsString } from 'class-validator';
import { CreateReviewDto } from '../../review/dto/review.dto';
import { PartialType } from '@nestjs/mapped-types';
import { Column } from 'typeorm';

export  class CreatePaymentDto {
  userId?: string;
  serviceId?: string;
  serviceName?: string;
  status: string;
  receiptUrl: string;
  last4: string;
  paymentMethod: string;
  paymentIntent: string;
  amount: number;
  chargeId: string;
}

export type ProviderTransferStatus =
  | 'pending'            // Connect: waiting for Stripe's automatic transfer
  | 'transferred'        // Connect: transfer done
  | 'pending_payout'     // Global Payouts: waiting for the weekly payout job
  | 'payout_processing'  // Global Payouts: batch created, payout sent to Stripe
  | 'paid'               // Global Payouts: Stripe confirmed the payout
  | 'payout_failed';     // Global Payouts: payout failed, needs attention

export  class GetPaymentResponseDto {
  userId?: string;
  serviceId?: string;
  serviceName?: string;
  status?: string;
  receiptUrl?: string;
  last4?: string;
  paymentMethod?: string;
  paymentIntent: string;
  amount?: number;
  chargeId?: string;
  createdAt?: Date;
  updatedAt?: Date;
  amount_gross?: number;
  provider_amount?: number;
  platform_fee_amount?: number;
  stripeTransferId: string;
  providerTransferStatus: ProviderTransferStatus;
  providerTransferredAt: Date;
}

export class UpdatePaymentDto extends PartialType(CreatePaymentDto) {
  @IsString()
  id: string;
}
export class UpsertPaymentDto extends PartialType(GetPaymentResponseDto) {
}

