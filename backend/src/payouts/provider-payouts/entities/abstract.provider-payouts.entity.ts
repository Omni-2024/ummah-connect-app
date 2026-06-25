import { AbstractBaseEntity } from '../../../users/entities/abstract.base.entity';

export enum ProviderPayoutStatus {
    DRAFT = 'DRAFT',
    APPROVED = 'APPROVED',
    PROCESSING = 'PROCESSING',
    PAID = 'PAID',
    FAILED = 'FAILED',
    CANCELLED = 'CANCELLED',
}

export abstract class AbstractProviderPayoutsEntity extends AbstractBaseEntity {
    providerId: string;

    sourceAmount: number;

    sourceCurrency: string;

    targetCurrency: string;

    targetAmount: number | null;

    status: ProviderPayoutStatus;

    wiseQuoteId: string | null;

    wiseTransferId: string | null;

    wiseStatus: string | null;

    failureReason: string | null;

    approvedBy: string | null;

    approvedAt: Date | null;

    paidAt: Date | null;
}