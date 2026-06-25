import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { PayoutService } from './payout.service';
import { PayoutController } from './payout.controller';
import {ProviderEarningModule} from "../provider-earnings/provider-earnings.module";
import {WiseModule} from "../../common/wise/wise.module";
import {ProviderPayoutEntity} from "./entities/provider-payouts.entity";

@Module({
    imports: [
        TypeOrmModule.forFeature([ProviderPayoutEntity]),
        ProviderEarningModule,
        WiseModule,
    ],
    controllers: [PayoutController],
    providers: [PayoutService],
    exports: [PayoutService],
})
export class ProviderPayoutModule {}