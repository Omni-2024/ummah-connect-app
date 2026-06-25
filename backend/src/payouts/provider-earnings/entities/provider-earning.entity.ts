import {
    BaseEntity,
    Column,
    CreateDateColumn, DeleteDateColumn,
    Entity,
    Index,
    PrimaryGeneratedColumn,
    UpdateDateColumn, VersionColumn,
} from 'typeorm';
import {AbstractProviderEarningEntity, ProviderEarningStatus} from "./abstract.provider-earning.entity";



@Entity('provider_earnings')
export class ProviderEarningEntity extends BaseEntity implements AbstractProviderEarningEntity  {
    @PrimaryGeneratedColumn('uuid', { name: '_id' })
    id: string;

    @CreateDateColumn({ name: 'created_at' })
    createdAt: Date;

    @UpdateDateColumn({ name: 'updated_at' })
    updatedAt: Date;

    @DeleteDateColumn({ name: 'deleted_at' })
    deletedAt: Date;

    @VersionColumn({ name: '_v' })
    version: number;

    @Index()
    @Column({ name: 'provider_id' })
    providerId: string;

    @Index()
    @Column({ name: 'user_id' })
    userId: string;

    @Index()
    @Column({ name: 'service_id' })
    serviceId: string;

    @Index({ unique: true })
    @Column({ name: 'payment_intent' })
    paymentIntent: string;

    @Column({ name: 'amount_gross', type: 'bigint' })
    amountGross: number;

    @Column({ name: 'platform_fee_amount', type: 'bigint' })
    platformFeeAmount: number;

    @Column({ name: 'provider_amount', type: 'bigint' })
    providerAmount: number;

    @Column({ default: 'usd' })
    currency: string;

    @Column({ name: 'payout_method', default: 'WISE' })
    payoutMethod: string;

    @Column({
        type: 'enum',
        enum: ProviderEarningStatus,
        default: ProviderEarningStatus.PENDING,
    })
    status: ProviderEarningStatus;

    @Column({ name: 'available_at' })
    availableAt: Date;

    @Column({ name: 'payout_id', nullable: true, default: null })
    payoutId: string;

    @Column({ name: 'failure_reason', nullable: true, default: null })
    failureReason: string;

}