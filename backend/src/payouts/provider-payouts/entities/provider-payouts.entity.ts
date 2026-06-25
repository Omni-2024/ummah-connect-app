import {
    BaseEntity,
    Column,
    CreateDateColumn,
    DeleteDateColumn,
    Entity,
    Index,
    PrimaryGeneratedColumn,
    UpdateDateColumn,
    VersionColumn,
} from 'typeorm';
import {
    AbstractProviderPayoutsEntity,
    ProviderPayoutStatus,
} from './abstract.provider-payouts.entity';

@Entity('provider_payouts')
export class ProviderPayoutEntity
    extends BaseEntity
    implements AbstractProviderPayoutsEntity
{
    @PrimaryGeneratedColumn('uuid', { name: '_id' })
    id: string;

    @CreateDateColumn({ name: 'created_at', type: 'timestamp' })
    createdAt: Date;

    @UpdateDateColumn({ name: 'updated_at', type: 'timestamp' })
    updatedAt: Date;

    @DeleteDateColumn({ name: 'deleted_at', type: 'timestamp', nullable: true })
    deletedAt: Date | null;

    @VersionColumn({ name: '_v' })
    version: number;

    @Index()
    @Column({ name: 'provider_id', type: 'uuid' })
    providerId: string;

    @Column({ name: 'source_amount', type: 'bigint' })
    sourceAmount: number;

    @Column({ name: 'source_currency', type: 'varchar', default: 'usd' })
    sourceCurrency: string;

    @Column({ name: 'target_currency', type: 'varchar', default: 'egp' })
    targetCurrency: string;

    @Column({
        name: 'target_amount',
        type: 'bigint',
        nullable: true,
        default: null,
    })
    targetAmount: number | null;

    @Column({
        name: 'status',
        type: 'enum',
        enum: ProviderPayoutStatus,
        default: ProviderPayoutStatus.DRAFT,
    })
    status: ProviderPayoutStatus;

    @Column({
        name: 'wise_quote_id',
        type: 'varchar',
        nullable: true,
        default: null,
    })
    wiseQuoteId: string | null;

    @Column({
        name: 'wise_transfer_id',
        type: 'varchar',
        nullable: true,
        default: null,
    })
    wiseTransferId: string | null;

    @Column({
        name: 'wise_status',
        type: 'varchar',
        nullable: true,
        default: null,
    })
    wiseStatus: string | null;

    @Column({
        name: 'failure_reason',
        type: 'text',
        nullable: true,
        default: null,
    })
    failureReason: string | null;

    @Column({
        name: 'approved_by',
        type: 'uuid',
        nullable: true,
        default: null,
    })
    approvedBy: string | null;

    @Column({
        name: 'approved_at',
        type: 'timestamp',
        nullable: true,
        default: null,
    })
    approvedAt: Date | null;

    @Column({
        name: 'paid_at',
        type: 'timestamp',
        nullable: true,
        default: null,
    })
    paidAt: Date | null;
}