import {
  BadRequestException,
  ConflictException,
  HttpStatus,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { UserRepository } from './user.repository';
import { ConfigService } from '@nestjs/config';
import { SearchUserDto, UpdateUserDto } from './dto/user.dto';
import { UserEntity } from './entities/user.entity';
import { UserRole } from './entities/abstract.user.entity';
import { ChangePasswordDtoNoOTP } from './dto/change-password-noOtp';
import { StreamService } from '../common/getStream/stream.service';
import { StripeService } from '../common/stripe/stripe.service';

@Injectable()
export class UsersService {
  private readonly baseUrl;
  private readonly s3BucketUrl;

  constructor(
    private readonly userRepo: UserRepository,
    private readonly configService: ConfigService,
    private readonly streamService: StreamService,
    private readonly stripeService: StripeService,
  ) {}

  async findAll({ limit, offset, query }: SearchUserDto) {
    try {
      let users, total;
      if (query) {
        const { usersList, count } = await this.userRepo.searchUsers({
          query,
          limit,
          offset,
        });
        users = usersList;
        total = count;
      } else {
        const { count, usersList } = await this.userRepo.getAllUsersAndCount({
          limit,
          offset,
        });
        total = count;
        users = usersList;
      }
      if (
        users instanceof Array &&
        users.length > 0 &&
        users[0] instanceof UserEntity &&
        total
      ) {
        return { data: users, meta: { total, limit, offset } };
      }
      return { status: HttpStatus.NOT_FOUND, error: 'No users found' };
    } catch (e) {
      return { status: HttpStatus.INTERNAL_SERVER_ERROR, error: e.message };
    }
  }

  async findAllBlocked({ limit, offset, query }: SearchUserDto) {
    try {
      let users, total;
      if (query) {
        const { usersList, count } = await this.userRepo.searchBlockedUsers({
          query,
          limit,
          offset,
        });
        users = usersList;
        total = count;
      } else {
        const { count, usersList } =
          await this.userRepo.getAllBlockedUsersAndCount({
            limit,
            offset,
          });
        total = count;
        users = usersList;
      }
      if (
        users instanceof Array &&
        users.length > 0 &&
        users[0] instanceof UserEntity &&
        total
      ) {
        return { data: users, meta: { total, limit, offset } };
      }
      return { status: HttpStatus.NOT_FOUND, error: 'No users found' };
    } catch (e) {
      return { status: HttpStatus.INTERNAL_SERVER_ERROR, error: e.message };
    }
  }

  async retrieveUser(id: string) {
    const user = await this.userRepo.findOneById(id);
    if (!user) {
      return { status: HttpStatus.NOT_FOUND, error: 'User not found' };
    }
    await this.userRepo.retrieveUser(user);
    return user;
  }

  async updateUser(updateUserDto: UpdateUserDto) {
    const user = await this.userRepo.updateUser(updateUserDto);
    if (!user) {
      return { status: HttpStatus.NOT_FOUND, error: 'User not found' };
    }
    await this.streamService.upsertUser(
      user.id,
      user.name ?? user.email,
      user.role,
    );
    // TODO: Send email to user
    return user;
  }

  async getUser(id: string) {
    const user = await this.userRepo.findOneById(id);
    if (!user) {
      return { status: HttpStatus.NOT_FOUND, error: 'User not found' };
    }
    return user;
  }

  async deleteCurrentUser(id: string) {
    try {
      const user = await this.userRepo.findOneById(id);
      if (!user) {
        return { status: HttpStatus.NOT_FOUND, error: 'User not found' };
      }
      await this.userRepo.deleteCurrentUser(user.id);
      return user;
    } catch (error) {
      return { status: HttpStatus.INTERNAL_SERVER_ERROR, error: error.message };
    }
  }

  async deleteUser(id: string) {
    const user = await this.userRepo.findOneById(id);
    if (!user) {
      return { status: HttpStatus.NOT_FOUND, error: 'User not found' };
    }
    await this.userRepo.deleteUser(user);
    return user;
  }

  async unblockUser(id: string) {
    const user = await this.userRepo.findOneById(id);
    if (!user) {
      return { status: HttpStatus.NOT_FOUND, error: 'User not found' };
    }
    await this.userRepo.unblockUser(user);
    return user;
  }

  async forceDeleteUser(id: string) {
    const user = await this.userRepo.findOneById(id);
    if (!user) {
      return { status: HttpStatus.NOT_FOUND, error: 'User not found' };
    }
    await this.userRepo.forceDelete(user);
    return user;
  }

  async changeStatus(id: string, status: boolean) {
    try {
      const user = await this.userRepo.changeStatus(id, status);
      if (!user) {
        return { status: HttpStatus.NOT_FOUND, error: 'User not found' };
      }
      return { status: HttpStatus.OK };
    } catch (error) {
      return { status: HttpStatus.INTERNAL_SERVER_ERROR, error: error.message };
    }
  }

  /**
   * A BUSINESS_ADMIN must have a successfully created/validated payout account.
   * The role is not modified on account creation failure. Completing bank/KYC
   * onboarding is separate and StripeService checks readiness before checkout.
   */
  async changeRole(id: string, role: UserRole) {
    let user = await this.userRepo.findOneById(id);
    if (!user) throw new NotFoundException('User not found');

    if (role === UserRole.BUSINESS_ADMIN) {
      // Call even if an account ID already exists: StripeService reuses and
      // validates existing accounts. The 'none' route means not set up yet.
      const result = await this.stripeService.createConnectedAccount(id);
      const accountId =
        result.payoutType === 'connect'
          ? result.stripeConnectAccountId
          : result.recipientAccountId;

      if (!accountId) {
        throw new BadRequestException(
          'Unable to create provider payout account',
        );
      }

      // StripeService persists the ID. Reload to avoid saving a stale entity
      // over the newly created payout account.
      user = await this.userRepo.findOneById(id);
      if (!user) throw new NotFoundException('User not found');

      const savedType = this.stripeService.getProviderPayoutType(user);
      const savedId =
        savedType === 'connect'
          ? user.stripeConnectAccountId
          : user.stripeRecipientAccountId;
      if (savedType !== result.payoutType || savedId !== accountId) {
        throw new ConflictException(
          'Payout account could not be verified in the database',
        );
      }
    }

    user.role = role;
    await this.userRepo.save(user);
    return { status: HttpStatus.OK, message: 'User role updated successfully' };
  }

  async changePassword(
    dto: ChangePasswordDtoNoOTP,
  ): Promise<{ message: string }> {
    const { id, oldPassword, newPassword } = dto;
    const user = await this.userRepo.findOneById(id);
    if (!user) throw new NotFoundException('User not found');

    const isMatch = await user.comparePassword(oldPassword);
    if (!isMatch) throw new UnauthorizedException('Old password is incorrect');

    user.password = newPassword;
    await user.hashPassword();
    await this.userRepo.save(user);
    return { message: 'Password updated successfully' };
  }

  async updateCustomerId(id: string, stripeCustomerId: string) {
    try {
      const user = await this.userRepo.updateCustomerId(id, stripeCustomerId);
      if (!user) {
        return { status: HttpStatus.NOT_FOUND, error: 'User not found' };
      }
      return { status: HttpStatus.OK };
    } catch (error) {
      return { status: HttpStatus.INTERNAL_SERVER_ERROR, error: error.message };
    }
  }
}
