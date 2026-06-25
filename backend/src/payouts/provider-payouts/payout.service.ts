import {
    BadRequestException,
    Injectable,
    NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ProviderEarningService } from '../provider-earnings/provider-earning.service';
import {ProviderPayoutEntity} from "./entities/provider-payouts.entity";
import {CreateProviderPayoutDto} from "./dto/payout.dto";
import {ProviderPayoutStatus} from "./entities/abstract.provider-payouts.entity";

@Injectable()
export class PayoutService {
    constructor(
        @InjectRepository(ProviderPayoutEntity)
        private readonly payoutRepo: Repository<ProviderPayoutEntity>,

        private readonly providerEarningService: ProviderEarningService,
    ) {}

    async createProviderPayout(dto: CreateProviderPayoutDto) {
        const earnings =
            await this.providerEarningService.getAvailableEarningsByIds(
                dto.providerId,
                dto.earningIds,
            );

        if (!earnings.length) {
            throw new BadRequestException(
                'No available earnings found for this provider',
            );
        }

        if (earnings.length !== dto.earningIds.length) {
            throw new BadRequestException(
                'Some earnings are not available, already paid, or do not belong to this provider',
            );
        }

        const currency = earnings[0].currency;

        const hasMixedCurrency = earnings.some(
            (earning) => earning.currency !== currency,
        );

        if (hasMixedCurrency) {
            throw new BadRequestException(
                'Cannot create one payout with mixed currencies',
            );
        }

        const sourceAmount = earnings.reduce((sum, earning) => {
            return sum + Number(earning.providerAmount);
        }, 0);

        if (sourceAmount <= 0) {
            throw new BadRequestException('Invalid payout amount');
        }

        const payout = this.payoutRepo.create({
            providerId: dto.providerId,
            sourceAmount,
            sourceCurrency: currency || 'usd',
            targetCurrency: dto.targetCurrency || 'egp',
            status: ProviderPayoutStatus.APPROVED,
            approvedBy: dto.approvedBy || null,
            approvedAt: new Date(),
        });

        const savedPayout = await this.payoutRepo.save(payout);

        await this.providerEarningService.markPayoutCreated(
            dto.providerId,
            dto.earningIds,
            savedPayout.id,
        );

        return {
            payout: savedPayout,
            earningsCount: earnings.length,
            sourceAmount,
            sourceAmountFormatted: sourceAmount / 100,
        };
    }

    async getPayoutById(payoutId: string) {
        const payout = await this.payoutRepo.findOne({
            where: {
                id: payoutId,
            },
        });

        if (!payout) {
            throw new NotFoundException('Payout not found');
        }

        return payout;
    }

    async getProviderPayouts(providerId: string) {
        return await this.payoutRepo.find({
            where: {
                providerId,
            },
            order: {
                createdAt: 'DESC',
            },
        });
    }

    async markProcessing(payoutId: string, wiseQuoteId?: string, wiseTransferId?: string) {
        const payout = await this.getPayoutById(payoutId);

        payout.status = ProviderPayoutStatus.PROCESSING;
        payout.wiseQuoteId = wiseQuoteId || payout.wiseQuoteId;
        payout.wiseTransferId = wiseTransferId || payout.wiseTransferId;
        payout.wiseStatus = 'PROCESSING';

        return await this.payoutRepo.save(payout);
    }

    async markPaid(payoutId: string, wiseStatus?: string) {
        const payout = await this.getPayoutById(payoutId);

        payout.status = ProviderPayoutStatus.PAID;
        payout.wiseStatus = wiseStatus || 'PAID';
        payout.paidAt = new Date();

        const savedPayout = await this.payoutRepo.save(payout);

        await this.providerEarningService.markPaidByPayoutId(payoutId);

        return savedPayout;
    }

    async markFailed(payoutId: string, reason?: string) {
        const payout = await this.getPayoutById(payoutId);

        payout.status = ProviderPayoutStatus.FAILED;
        payout.failureReason = reason || 'Payout failed';

        const savedPayout = await this.payoutRepo.save(payout);

        await this.providerEarningService.markFailedByPayoutId(
            payoutId,
            payout.failureReason,
        );

        return savedPayout;
    }
}