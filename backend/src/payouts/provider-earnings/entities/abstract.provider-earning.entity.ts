import {AbstractBaseEntity} from "../../../users/entities/abstract.base.entity";

export declare abstract class AbstractProviderEarningEntity extends AbstractBaseEntity {

    providerId: string;


    userId: string;


    serviceId: string;


    paymentIntent: string;

    amountGross: number;

    platformFeeAmount: number;

    providerAmount: number;

    currency: string;

    payoutMethod: string;

    status: ProviderEarningStatus;

    availableAt: Date;

    payoutId: string;

    failureReason: string;
}

export enum ProviderEarningStatus {
    PENDING = 'PENDING',
    AVAILABLE = 'AVAILABLE',
    PAYOUT_CREATED = 'PAYOUT_CREATED',
    PAID = 'PAID',
    CANCELLED = 'CANCELLED',
    FAILED = 'FAILED',
}