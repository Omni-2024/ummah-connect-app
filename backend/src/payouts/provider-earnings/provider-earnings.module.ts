import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ProviderEarningEntity } from './entities/provider-earning.entity';
import { ProviderEarningService } from './provider-earning.service';
import { ProviderEarningController } from './provider-earning.controller';

@Module({
    imports: [TypeOrmModule.forFeature([ProviderEarningEntity])],
    controllers: [ProviderEarningController],
    providers: [ProviderEarningService],
    exports: [ProviderEarningService],
})
export class ProviderEarningModule {}