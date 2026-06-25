import { Body, Controller, Get, Param, Post } from '@nestjs/common';
import { PayoutService } from './payout.service';
import { Roles } from '../../auth/decorator/role.decorator';
import { UserRole } from '../../users/entities/abstract.user.entity';
import {CreateProviderPayoutDto} from "./dto/payout.dto";

@Controller('provider-payouts')
export class PayoutController {
    constructor(private readonly payoutService: PayoutService) {}

    @Roles([UserRole.BUSINESS_ADMIN])
    @Post()
    async createProviderPayout(@Body() dto: CreateProviderPayoutDto) {
        return await this.payoutService.createProviderPayout(dto);
    }

    @Roles([UserRole.BUSINESS_ADMIN])
    @Get('provider/:providerId')
    async getProviderPayouts(@Param('providerId') providerId: string) {
        return await this.payoutService.getProviderPayouts(providerId);
    }

    @Roles([UserRole.BUSINESS_ADMIN])
    @Get(':payoutId')
    async getPayoutById(@Param('payoutId') payoutId: string) {
        return await this.payoutService.getPayoutById(payoutId);
    }
}