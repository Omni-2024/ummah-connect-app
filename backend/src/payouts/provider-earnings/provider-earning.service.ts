import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, LessThanOrEqual, Repository } from 'typeorm';
import {ProviderEarningEntity} from "./entities/provider-earning.entity";
import {ProviderEarningStatus} from "./entities/abstract.provider-earning.entity";


@Injectable()
export class ProviderEarningService {
    constructor(
        @InjectRepository(ProviderEarningEntity)
        private readonly providerEarningRepo: Repository<ProviderEarningEntity>,
    ) {}

    async createPendingEarning(data: {
        providerId: string;
        userId: string;
        serviceId: string;
        paymentIntent: string;
        amountGross: number;
        platformFeeAmount: number;
        providerAmount: number;
        currency?: string;
        payoutMethod?: string;
        availableAt?: Date;
    }) {
        const existing = await this.providerEarningRepo.findOne({
            where: {
                paymentIntent: data.paymentIntent,
            },
        });

        if (existing) {
            return existing;
        }

        const earning = this.providerEarningRepo.create({
            providerId: data.providerId,
            userId: data.userId,
            serviceId: data.serviceId,
            paymentIntent: data.paymentIntent,

            amountGross: data.amountGross,
            platformFeeAmount: data.platformFeeAmount,
            providerAmount: data.providerAmount,

            currency: data.currency || 'usd',
            payoutMethod: data.payoutMethod || 'WISE',
            status: ProviderEarningStatus.PENDING,

            availableAt:
                data.availableAt ||
                new Date(Date.now() + 14 * 24 * 60 * 60 * 1000),
        });

        return await this.providerEarningRepo.save(earning);
    }

    async markAvailableEarnings() {
        const earnings = await this.providerEarningRepo.find({
            where: {
                status: ProviderEarningStatus.PENDING,
                availableAt: LessThanOrEqual(new Date()),
            },
        });

        if (!earnings.length) {
            return { updated: 0 };
        }

        for (const earning of earnings) {
            earning.status = ProviderEarningStatus.AVAILABLE;
        }

        await this.providerEarningRepo.save(earnings);

        return { updated: earnings.length };
    }

    async getAvailableEarningsForProvider(providerId: string) {
        return await this.providerEarningRepo.find({
            where: {
                providerId,
                status: ProviderEarningStatus.AVAILABLE,
            },
            order: {
                createdAt: 'ASC',
            },
        });
    }

    async getProviderBalance(providerId: string) {
        const earnings = await this.getAvailableEarningsForProvider(providerId);

        const availableAmount = earnings.reduce((sum, earning) => {
            return sum + Number(earning.providerAmount);
        }, 0);

        return {
            providerId,
            currency: earnings[0]?.currency || 'usd',
            availableAmount,
            availableAmountFormatted: availableAmount / 100,
            earningsCount: earnings.length,
        };
    }

    async markPayoutCreated(
        providerId: string,
        earningIds: string[],
        payoutId: string,
    ) {
        if (!earningIds.length) {
            return { updated: 0 };
        }

        const earnings = await this.providerEarningRepo.find({
            where: {
                id: In(earningIds),
                providerId,
                status: ProviderEarningStatus.AVAILABLE,
            },
        });

        if (!earnings.length) {
            return { updated: 0 };
        }

        for (const earning of earnings) {
            earning.status = ProviderEarningStatus.PAYOUT_CREATED;
            earning.payoutId = payoutId;
        }

        await this.providerEarningRepo.save(earnings);

        return { updated: earnings.length };
    }

    async markPaidByPayoutId(payoutId: string) {
        const earnings = await this.providerEarningRepo.find({
            where: {
                payoutId,
                status: ProviderEarningStatus.PAYOUT_CREATED,
            },
        });

        if (!earnings.length) {
            return { updated: 0 };
        }

        for (const earning of earnings) {
            earning.status = ProviderEarningStatus.PAID;
        }

        await this.providerEarningRepo.save(earnings);

        return { updated: earnings.length };
    }

    async markFailedByPayoutId(payoutId: string, reason?: string) {
        const earnings = await this.providerEarningRepo.find({
            where: {
                payoutId,
                status: ProviderEarningStatus.PAYOUT_CREATED,
            },
        });

        if (!earnings.length) {
            return { updated: 0 };
        }

        for (const earning of earnings) {
            earning.status = ProviderEarningStatus.FAILED;
            earning.failureReason = reason || 'Payout failed';
        }

        await this.providerEarningRepo.save(earnings);

        return { updated: earnings.length };
    }

    async cancelByPaymentIntent(paymentIntent: string, reason?: string) {
        const earning = await this.providerEarningRepo.findOne({
            where: {
                paymentIntent,
            },
        });

        if (!earning) {
            return null;
        }

        earning.status = ProviderEarningStatus.CANCELLED;
        earning.failureReason = reason || 'Payment refunded or cancelled';

        return await this.providerEarningRepo.save(earning);
    }

    async getAvailableEarningsByIds(providerId: string, earningIds: string[]) {
        if (!earningIds.length) {
            return [];
        }

        return await this.providerEarningRepo.find({
            where: {
                id: In(earningIds),
                providerId,
                status: ProviderEarningStatus.AVAILABLE,
            },
            order: {
                createdAt: 'ASC',
            },
        });
    }
}