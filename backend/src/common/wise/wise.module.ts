import { Module } from '@nestjs/common';
import { WiseService } from './wise.service';
import { WiseController } from './wise.controller';

@Module({
    controllers: [WiseController],
    providers: [WiseService],
    exports: [WiseService],
})
export class WiseModule {}