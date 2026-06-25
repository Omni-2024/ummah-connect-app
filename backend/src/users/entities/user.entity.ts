import {
  BaseEntity,
  Column,
  CreateDateColumn,
  DeleteDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
  VersionColumn,
} from 'typeorm';
import * as bcrypt from 'bcrypt';
import { Exclude } from 'class-transformer';
import {AbstractUserEntity, Gender, PayoutMethod, PayoutStatus, SigninMethod, UserRole} from './abstract.user.entity';

@Entity('user')
export class UserEntity extends BaseEntity implements AbstractUserEntity {
  async comparePassword(password: string) {
    return await bcrypt.compare(password, this.password);
  }

  async hashPassword() {
    this.salt = await bcrypt.genSalt(10);
    this.password = await bcrypt.hash(this.password, this.salt);
  }

  @PrimaryGeneratedColumn('uuid', { name: '_id' })
  id: string;

  @CreateDateColumn({ name: 'created_at' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at' })
  updatedAt: Date;

  @DeleteDateColumn({ name: 'deleted_at' })
  deletedAt: Date;

  @VersionColumn({ name: '_v' })
  version: number;

  @Column()
  name: string;

  @Column({ nullable: true, default: null })
  bio: string;

  @Index('email-index', { unique: true })
  @Column({ unique: true })
  email: string;

  @Exclude({ toPlainOnly: true })
  @Column({ nullable: true, default: null })
  password: string;

  @Column({ nullable: true, default: null })
  token: string;

  @Column({ type: 'enum', enum: UserRole, default: UserRole.USER })
  role: UserRole;

  @Column({ type: 'enum', enum: Gender, default: Gender.MALE})
  gender: Gender;

  @Exclude({ toPlainOnly: true })
  @Column({ nullable: true, default: null })
  salt: string;

  @Column({ default: true })
  active: boolean;

  @Column({name: 'same_gender_allow', default: false })
  sameGenderAllow: boolean;

  @Column({ default: false })
  verified: boolean;

  @Column({ name: 'stripe_connect_acc_id', nullable: true, default: null })
  stripeConnectAccountId: string;

  @Column({ name: 'stripe_id', nullable: true, default: null })
  stripeId: string;

  @Column({ nullable: true, default: null, type: 'simple-array' })
  designations: string[];

  @Column({ nullable: true, default: null, type: 'simple-array' })
  interests: string[];

  @Column({ nullable: true, default: null, name: 'profile_image' })
  profileImage: string;

  @Column({ nullable: true, default: null })
  specializations: string;

  @Column({ nullable: true, default: null })
  company: string;

  @Column({ nullable: true, default: null })
  country: string;

  @Column({ nullable: true, default: null, type: 'simple-array' })
  languages: string[];

  @Column({ nullable: true, default: null })
  contactNumber: string;

  @Column({
    nullable: true,
    default: null,
    name: 'average_score',
    type: 'real',
  })
  averageScore: number;

  @Column({ nullable: true, default: null, name: 'total_cme', type: 'real' })
  totalCme: number;

  @Column({ nullable: true, default: null, name: 'total_services' })
  totalServices: number;

  @Column({ nullable: true, default: null, name: 'total_services_completed' })
  totalServicesCompleted: number;

  @Column({ nullable: true, default: null, name: 'total_active_services' })
  totalActiveServices: number;

  @Column({ default: true, name: 'is_first_login' })
  isFirstLogin: boolean;

  @Column({
    type: 'enum',
    enum: SigninMethod,
    default: SigninMethod.SOCIAL,
    name: 'signin_method',
  })
  signinMethod: SigninMethod;

  @Exclude({ toPlainOnly: true })
  @Column({ nullable: true, default: null })
  otp: string;

  @Column({ name: 'otp_expires', nullable: true, default: null })
  otpExpires: Date;

  @Column({ name: 'best_seller_expires', nullable: true, default: null })
  bestSellerExpires: Date;

  @Column({ nullable: true, default: null })
  stripeCustomerId: string;

  @Column({
    name: 'total_review_score',
    default: 0,
    type: 'bigint',
    nullable: true,
  })
  totalReviewScore: number;

  @Column({
    name: 'total_review_count',
    default: 0,
    type: 'bigint',
    nullable: true,
  })
  totalReviewCount: number;

  @Column({
    name: 'average_review_score',
    type: 'decimal', // Change to 'decimal' or 'numeric'
    precision: 4, // Total number of digits
    scale: 1, // Number of digits after the decimal point
    default: 0,
    nullable: true,
  })
  averageReviewScore: number;

  @Column({
    name: 'payout_method',
    type: 'enum',
    enum: PayoutMethod,
    nullable: true,
    default: null,
  })
  payoutMethod: PayoutMethod;

  @Column({
    name: 'wise_recipient_id',
    nullable: true,
    default: null,
  })
  wiseRecipientId: string;

  @Column({
    name: 'payout_currency',
    nullable: true,
    default: null,
  })
  payoutCurrency: string; // example: EGP

  @Column({
    name: 'payout_country',
    nullable: true,
    default: null,
  })
  payoutCountry: string; // example: EG

  @Column({
    name: 'payout_status',
    type: 'enum',
    enum: PayoutStatus,
    nullable: true,
    default: null,
  })
  payoutStatus: PayoutStatus;

  @Column({
    name: 'iban_masked',
    nullable: true,
    default: null,
  })
  ibanMasked: string;

  @Column({
    name: 'payout_failure_reason',
    nullable: true,
    default: null,
  })
  payoutFailureReason: string;
}
