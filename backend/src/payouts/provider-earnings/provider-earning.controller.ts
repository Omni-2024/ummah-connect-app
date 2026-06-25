import { Body, Controller, Get, Param, Post } from '@nestjs/common';
import { ProviderEarningService } from './provider-earning.service';
import { Roles } from '../../auth/decorator/role.decorator';
import { UserRole } from '../../users/entities/abstract.user.entity';
import { IsOptional, IsString } from 'class-validator';

class CancelProviderEarningDto {
    @IsString()
    paymentIntent: string;

    @IsOptional()
    @IsString()
    reason?: string;
}

@Controller('provider-earnings')
export class ProviderEarningController {
    constructor(
        private readonly providerEarningService: ProviderEarningService,
    ) {}

    /**
     * Admin/system endpoint.
     * This moves old PENDING earnings to AVAILABLE
     * when availableAt <= now.
     *
     * Later, run this with a cron job instead of clicking manually.
     */
    @Roles([UserRole.BUSINESS_ADMIN])
    @Post('mark-available')
    async markAvailableEarnings() {
        return await this.providerEarningService.markAvailableEarnings();
    }

    /**
     * Admin endpoint.
     * Shows all AVAILABLE earnings for one provider.
     */
    @Roles([UserRole.BUSINESS_ADMIN])
    @Get('provider/:providerId/available')
    async getAvailableEarningsForProvider(
        @Param('providerId') providerId: string,
    ) {
        return await this.providerEarningService.getAvailableEarningsForProvider(
            providerId,
        );
    }

    /**
     * Admin endpoint.
     * Shows provider payable balance.
     */
    @Roles([UserRole.BUSINESS_ADMIN])
    @Get('provider/:providerId/balance')
    async getProviderBalance(@Param('providerId') providerId: string) {
        return await this.providerEarningService.getProviderBalance(providerId);
    }

    /**
     * Admin/system endpoint.
     * Use this if payment is refunded/cancelled/disputed.
     */
    @Roles([UserRole.BUSINESS_ADMIN])
    @Post('cancel')
    async cancelByPaymentIntent(@Body() dto: CancelProviderEarningDto) {
        return await this.providerEarningService.cancelByPaymentIntent(
            dto.paymentIntent,
            dto.reason,
        );
    }
}