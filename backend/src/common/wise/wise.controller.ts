import { Body, Controller, Get, Param, Post } from '@nestjs/common';
import { WiseService } from './wise.service';
import { Roles } from '../../auth/decorator/role.decorator';
import { UserRole } from '../../users/entities/abstract.user.entity';
import {
    CreateWiseQuoteDto,
    CreateWiseRecipientDto,
    CreateWiseTransferDto,
    FundWiseTransferDto,
} from './dto/wise.dto';

@Controller('wise')
export class WiseController {
    constructor(private readonly wiseService: WiseService) {}

    @Roles([UserRole.BUSINESS_ADMIN])
    @Get('profile')
    async getProfileInfo() {
        return await this.wiseService.getProfileInfo();
    }

    @Roles([UserRole.BUSINESS_ADMIN])
    @Post('quotes')
    async createQuote(@Body() dto: CreateWiseQuoteDto) {
        return await this.wiseService.createQuote(dto);
    }

    @Roles([UserRole.BUSINESS_ADMIN])
    @Post('recipients')
    async createRecipient(@Body() dto: CreateWiseRecipientDto) {
        return await this.wiseService.createRecipient(dto);
    }

    @Roles([UserRole.BUSINESS_ADMIN])
    @Post('transfers')
    async createTransfer(@Body() dto: CreateWiseTransferDto) {
        return await this.wiseService.createTransfer(dto);
    }

    @Roles([UserRole.BUSINESS_ADMIN])
    @Post('transfers/:transferId/fund')
    async fundTransfer(
        @Param('transferId') transferId: string,
        @Body() dto: FundWiseTransferDto,
    ) {
        return await this.wiseService.fundTransfer(transferId, dto);
    }

    @Roles([UserRole.BUSINESS_ADMIN])
    @Get('transfers/:transferId')
    async getTransfer(@Param('transferId') transferId: string) {
        return await this.wiseService.getTransfer(transferId);
    }
}