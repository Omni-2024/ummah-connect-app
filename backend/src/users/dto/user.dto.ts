import {
  IsArray,
  IsBoolean, IsEnum,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
} from 'class-validator';
import { PartialType } from '@nestjs/mapped-types';
import { CreateServiceDto } from '../../services/dto/service.dto';
import {Gender, PayoutMethod, PayoutStatus} from '../entities/abstract.user.entity';

export class PaginatedRequestDto {
  limit?: number;
  offset?: number;
}

export class SearchUserDto extends PaginatedRequestDto {
  @IsString()
  query?: string;
}

export class UpdateUserDto {
  @IsString()
  id: string;

  @IsOptional()
  @IsString()
  name?: string;

  @IsOptional()
  @IsString()
  gender?: Gender;

  @IsOptional()
  @IsBoolean()
  sameGenderAllow?: boolean;

  @IsOptional()
  @IsString()
  bio?: string;

  @IsArray()
  @IsOptional()
  designations?: string[];

  @IsArray()
  @IsOptional()
  interests?: string[];

  @IsString()
  @IsOptional()
  profileImage?: string;

  @IsString()
  @IsOptional()
  specializations?: string;

  @IsString()
  @IsOptional()
  company?: string;

  @IsString()
  @IsOptional()
  country?: string;

  @IsString()
  @IsOptional()
  contactNumber?: string;

  @IsArray()
  @IsOptional()
  languages?: string[];

  @IsOptional()
  @IsInt()
  totalReviewScore?: number;

  @IsOptional()
  @IsInt()
  totalReviewCount?: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  averageReviewScore?: number;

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

export class CreatePaymentDto {
  @IsOptional()
  @IsString()
  userId?: string;

  @IsOptional()
  @IsString()
  serviceId?: string;

  @IsOptional()
  @IsString()
  serviceName?: string;

  @IsString()
  status: string;

  @IsString()
  receiptUrl: string;

  @IsString()
  last4: string;

  @IsString()
  paymentMethod: string;

  @IsString()
  paymentIntent: string;

  @IsNumber()
  amount: number;

  @IsString()
  chargeId: string;
}

export class UpdatePaymentDto extends PartialType(CreatePaymentDto) {

  @IsString()
  id: string;
}

