import { IsArray, IsNotEmpty, IsOptional, IsString } from 'class-validator';

export class CreateProviderPayoutDto {
    @IsString()
    @IsNotEmpty()
    providerId: string;

    @IsArray()
    earningIds: string[];

    @IsOptional()
    @IsString()
    approvedBy?: string;

    @IsOptional()
    @IsString()
    targetCurrency?: string;
}