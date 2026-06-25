import {
    IsBoolean,
    IsEnum,
    IsNotEmpty,
    IsObject,
    IsOptional,
    IsString,
} from 'class-validator';
import {PayoutMethod, PayoutStatus} from "../../../users/entities/abstract.user.entity";

export class CreateProviderWiseRecipientDto {
    @IsString()
    @IsNotEmpty()
    providerId: string;

    @IsString()
    @IsNotEmpty()
    accountHolderName: string;

    @IsString()
    @IsNotEmpty()
    currency: string; // EGP

    @IsString()
    @IsNotEmpty()
    country: string; // EG

    @IsString()
    @IsNotEmpty()
    type: string; // Wise recipient type, example: iban

    @IsOptional()
    @IsBoolean()
    ownedByCustomer?: boolean;

    @IsObject()
    details: Record<string, any>; // Wise dynamic bank details
}

export class UpdateProviderPayoutInfoDto {
    @IsString()
    @IsNotEmpty()
    providerId: string;

    @IsOptional()
    @IsEnum(PayoutMethod)
    payoutMethod?: PayoutMethod;

    @IsOptional()
    @IsString()
    wiseRecipientId?: string;

    @IsOptional()
    @IsString()
    payoutCurrency?: string;

    @IsOptional()
    @IsString()
    payoutCountry?: string;

    @IsOptional()
    @IsEnum(PayoutStatus)
    payoutStatus?: PayoutStatus;

    @IsOptional()
    @IsString()
    ibanMasked?: string;

    @IsOptional()
    @IsString()
    payoutFailureReason?: string;
}