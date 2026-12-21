import {
  BaseEntity,
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';
import * as paymentDto from './dto/payment.dto';

@Entity('payment')
export class PaymentEntity extends BaseEntity {
  @PrimaryGeneratedColumn('uuid', { name: '_id' })
  id: string;

  @CreateDateColumn({ name: 'created_at' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at' })
  updatedAt: Date;

  @Column('uuid', { name: 'user_id', nullable: true })
  userId?: string;

  @Column('uuid', { name: 'service_id', nullable: true })
  serviceId?: string;

  @Column({ nullable: true })
  serviceName?: string;

  @Column({ nullable: true })
  status?: string;

  @Column({ nullable: true })
  amount_gross?: number;

  @Column({ nullable: true })
  provider_amount?: number;

  @Column({ nullable: true })
  platform_fee_amount?: number;

  @Column({ nullable: true })
  stripeTransferId: string;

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
  providerTransferStatus: paymentDto.ProviderTransferStatus;

  @Column({ type: 'timestamptz', nullable: true })
  providerTransferredAt: Date;

  @Column({ nullable: true })
  receiptUrl?: string;

  @Column({ nullable: true })
  last4?: string;

  @Column({ nullable: true })
  paymentMethod?: string;

  @Column({ unique: true })
  paymentIntent: string;

  @Column({ nullable: true })
  amount?: number;

  @Column({ unique: true, nullable: true })
  chargeId?: string;

  @CreateDateColumn({ name: 'paid_at' })
  paidToProviderDate?: Date;

  @Column({ default: false })
  paidToProvider?: boolean;

  @Column({ type: 'varchar', nullable: true })
  payoutBatchId?: string;

  @Column({ type: 'varchar', nullable: true })
  stripePayoutIntentId?: string;
}
