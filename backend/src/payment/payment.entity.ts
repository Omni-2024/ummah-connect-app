import {
  BaseEntity,
  Column,
  CreateDateColumn,
  Entity,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';
import * as dto from './dto/payment.dto';

@Entity('payment')
export class PaymentEntity extends BaseEntity {
  @PrimaryGeneratedColumn('uuid', { name: '_id' }) id: string;
  @CreateDateColumn({ name: 'created_at' }) createdAt: Date;
  @UpdateDateColumn({ name: 'updated_at' }) updatedAt: Date;
  @Column('uuid', { name: 'user_id', nullable: true }) userId?: string;
  @Column('uuid', { name: 'service_id', nullable: true }) serviceId?: string;
  @Column({ nullable: true }) serviceName?: string;
  @Column({ nullable: true }) status?: string;
  @Column({ nullable: true }) amount_gross?: number;
  @Column({ nullable: true }) provider_amount?: number;
  @Column({ nullable: true }) platform_fee_amount?: number;
  @Column({ nullable: true }) stripeTransferId: string;
  @Column({
    type: 'enum',
    enum: [
      'pending',
      'transferred',
      'pending_payout',
      'payout_processing',
      'paid',
      'payout_failed',
    ],
    default: 'pending',
  })
  providerTransferStatus: dto.ProviderTransferStatus;
  @Column({ type: 'timestamptz', nullable: true }) providerTransferredAt: Date;
  @Column({ nullable: true }) receiptUrl?: string;
  @Column({ nullable: true }) last4?: string;
  @Column({ nullable: true }) paymentMethod?: string;
  @Column({ unique: true }) paymentIntent: string;
  @Column({ nullable: true }) amount?: number;
  @Column({ unique: true, nullable: true }) chargeId?: string;
  @Column({ name: 'paid_at', type: 'timestamptz', nullable: true })
  paidToProviderDate?: Date;
  @Column({ default: false }) paidToProvider?: boolean;
  @Column({ type: 'varchar', nullable: true }) payoutBatchId?: string;
  @Column({ type: 'varchar', nullable: true }) stripePayoutIntentId?: string;
  @Column({ type: 'timestamptz', nullable: true }) customerPaidAt?: Date;
  @Column({ type: 'timestamptz', nullable: true }) payoutEligibleAt?: Date;
  @Column({ type: 'timestamptz', nullable: true }) refundEligibleUntil?: Date;
  @Column({ type: 'timestamptz', nullable: true }) payoutInitiatedAt?: Date;
  @Column({ type: 'timestamptz', nullable: true }) payoutObservedAt?: Date;
  @Column({ type: 'timestamptz', nullable: true }) refundedAt?: Date;
  @Column({ type: 'uuid', nullable: true }) providerIdAtPurchase?: string;
  @Column({ type: 'varchar', nullable: true }) currency?: string;
  @Column({ type: 'varchar', nullable: true }) payoutCurrency?: string;
  @Column({ type: 'varchar', nullable: true })
  payoutType?: dto.PaymentPayoutType;
  @Column({ type: 'integer', nullable: true }) actualPayoutAmount?: number;
  @Column({ type: 'integer', nullable: true }) plannedPayoutAmount?: number;
  @Column({ type: 'integer', default: 0 }) refundedAmount: number;
  @Column({ type: 'integer', default: 0 }) pendingRefundAmount: number;
  @Column({ type: 'varchar', default: 'none' }) refundStatus: dto.RefundStatus;
  @Column({ type: 'uuid', nullable: true }) refundOperationId?: string;
  @Column({ type: 'boolean', default: false }) reviewRequired: boolean;
  @Column({ type: 'timestamptz', nullable: true, select: false })
  legacyPaidAt?: Date;
}
