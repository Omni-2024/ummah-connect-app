import {
    IsBoolean,
    IsIn,
    IsNotEmpty,
    IsNumber,
    IsObject,
    IsOptional,
    IsString,
    ValidateIf,
} from 'class-validator';

export class CreateWiseQuoteDto {
    @IsString()
    @IsNotEmpty()
    sourceCurrency: string; // USD

    @IsString()
    @IsNotEmpty()
    targetCurrency: string; // EGP

    @ValidateIf((o) => o.targetAmount === undefined || o.targetAmount === null)
    @IsNumber()
    sourceAmount?: number; // 40

    @ValidateIf((o) => o.sourceAmount === undefined || o.sourceAmount === null)
    @IsNumber()
    targetAmount?: number;

    @IsOptional()
    @IsString()
    payOut?: string;

    @IsOptional()
    @IsString()
    preferredPayIn?: string;
}

export class CreateWiseRecipientDto {
    @IsString()
    @IsNotEmpty()
    accountHolderName: string;

    @IsString()
    @IsNotEmpty()
    currency: string; // EGP

    @IsString()
    @IsNotEmpty()
    type: string; // example: iban, but confirm with Wise requirements

    @IsOptional()
    @IsBoolean()
    ownedByCustomer?: boolean;

    @IsObject()
    details: Record<string, any>;
}

export class CreateWiseTransferDto {
    @IsNumber()
    targetAccount: number; // Wise recipient/account id

    @IsString()
    @IsNotEmpty()
    quoteUuid: string;

    @IsOptional()
    @IsString()
    customerTransactionId?: string;

    @IsObject()
    details: {
        reference: string;
        transferPurpose?: string;
        sourceOfFunds?: string;
    };
}

export class FundWiseTransferDto {
    @IsOptional()
    @IsIn(['BALANCE', 'TRUSTED_PRE_FUND_TX', 'TRUSTED_PRE_FUND_BULK'])
    type?: 'BALANCE' | 'TRUSTED_PRE_FUND_TX' | 'TRUSTED_PRE_FUND_BULK';

    @IsOptional()
    @IsNumber()
    balanceId?: number;
}