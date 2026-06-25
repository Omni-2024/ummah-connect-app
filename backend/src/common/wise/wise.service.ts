import {
    BadRequestException,
    HttpStatus,
    Injectable,
    InternalServerErrorException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'crypto';
import {
    CreateWiseQuoteDto,
    CreateWiseRecipientDto,
    CreateWiseTransferDto,
    FundWiseTransferDto,
} from './dto/wise.dto';

@Injectable()
export class WiseService {
    private readonly wiseBaseUrl: string;
    private readonly apiKey: string;
    private readonly profileId: string;
    private readonly balanceId?: number;

    constructor(private readonly configService: ConfigService) {
        this.wiseBaseUrl =
            this.configService.get<string>('WISE_BASE_URL') ||
            'https://api.wise-sandbox.com';

        this.apiKey = this.configService.getOrThrow<string>('WISE_API_KEY');
        this.profileId = this.configService.getOrThrow<string>('WISE_PROFILE_ID');

        const balanceId = this.configService.get<string>('WISE_BALANCE_ID');
        this.balanceId = balanceId ? Number(balanceId) : undefined;

        if (this.balanceId !== undefined && Number.isNaN(this.balanceId)) {
            throw new Error('Invalid WISE_BALANCE_ID');
        }
    }

    async getProfileInfo() {
        return {
            status: HttpStatus.OK,
            data: {
                profileId: this.profileId,
                baseUrl: this.wiseBaseUrl,
                hasBalanceId: Boolean(this.balanceId),
            },
        };
    }

    async createQuote(dto: CreateWiseQuoteDto) {
        if (!dto.sourceAmount && !dto.targetAmount) {
            throw new BadRequestException(
                'Either sourceAmount or targetAmount is required',
            );
        }

        if (dto.sourceAmount && dto.targetAmount) {
            throw new BadRequestException(
                'Send either sourceAmount or targetAmount, not both',
            );
        }

        const body = {
            sourceCurrency: dto.sourceCurrency.toUpperCase(),
            targetCurrency: dto.targetCurrency.toUpperCase(),
            sourceAmount: dto.sourceAmount ?? null,
            targetAmount: dto.targetAmount ?? null,
            payOut: dto.payOut ?? null,
            preferredPayIn: dto.preferredPayIn ?? null,
        };

        return await this.request<any>(
            'POST',
            `/v3/profiles/${this.profileId}/quotes`,
            body,
        );
    }

    async createRecipient(dto: CreateWiseRecipientDto) {
        /**
         * Do not hardcode Egypt recipient fields forever.
         * Wise recipient details are dynamic by currency/country/route.
         */
        const body = {
            currency: dto.currency.toUpperCase(),
            type: dto.type,
            profile: Number(this.profileId),
            ownedByCustomer: dto.ownedByCustomer ?? true,
            accountHolderName: dto.accountHolderName,
            details: dto.details,
        };

        return await this.request<any>('POST', '/v1/accounts?refund=false', body);
    }

    async createTransfer(dto: CreateWiseTransferDto) {
        const body = {
            targetAccount: dto.targetAccount,
            quoteUuid: dto.quoteUuid,
            customerTransactionId: dto.customerTransactionId || randomUUID(),
            details: dto.details,
        };

        return await this.request<any>('POST', '/v1/transfers', body);
    }

    async fundTransfer(transferId: string | number, dto: FundWiseTransferDto) {
        const type = dto.type || 'BALANCE';

        const body: Record<string, any> = {
            type,
        };

        if (type === 'BALANCE') {
            const balanceId = dto.balanceId ?? this.balanceId;

            if (!balanceId) {
                throw new BadRequestException(
                    'balanceId is required for BALANCE funding. Set WISE_BALANCE_ID or pass balanceId.',
                );
            }

            body.balanceId = balanceId;
        }

        return await this.request<any>(
            'POST',
            `/v3/profiles/${this.profileId}/transfers/${transferId}/payments`,
            body,
        );
    }

    async getTransfer(transferId: string | number) {
        return await this.request<any>('GET', `/v1/transfers/${transferId}`);
    }

    private async request<T>(
        method: 'GET' | 'POST' | 'PUT' | 'DELETE',
        path: string,
        body?: any,
    ): Promise<T> {
        const url = `${this.wiseBaseUrl}${path}`;

        const response = await fetch(url, {
            method,
            headers: {
                Authorization: `Bearer ${this.apiKey}`,
                'Content-Type': 'application/json',
                'X-External-Correlation-Id': randomUUID(),
            },
            body: body ? JSON.stringify(body) : undefined,
        });

        const text = await response.text();

        let data: any = null;

        try {
            data = text ? JSON.parse(text) : null;
        } catch {
            data = text;
        }

        if (!response.ok) {
            console.error('Wise API error:', {
                status: response.status,
                method,
                path,
                response: data,
            });

            if (response.status >= 400 && response.status < 500) {
                throw new BadRequestException({
                    message: 'Wise API request failed',
                    status: response.status,
                    error: data,
                });
            }

            throw new InternalServerErrorException({
                message: 'Wise API server error',
                status: response.status,
                error: data,
            });
        }

        return data as T;
    }
}