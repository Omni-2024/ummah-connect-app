import {
  Injectable,
  CanActivate,
  ExecutionContext,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { UserPayloadService } from '../user.payload.service';
import { Roles } from '../decorator/role.decorator';
import { AuthService } from '../auth.service';
import { Request } from 'express';
import { UserRole } from '../../users/entities/abstract.user.entity';
import { JwtPayload } from '../types/jwt-payload.type';

type AuthenticatedRequest = Request & {
  user?: JwtPayload;
};

@Injectable()
export class UmmahCommunityGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly userPayloadService: UserPayloadService,
    private readonly authService: AuthService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (this.isPublic(context)) {
      return true;
    }

    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();

    const token = this.extractTokenFromHeader(request);

    if (!token) {
      throw new UnauthorizedException();
    }

    const payload = await this.authService.validateToken(token);

    if (!payload?.data?.id || !payload?.data?.role) {
      throw new UnauthorizedException('Invalid token payload');
    }

    const { id, email, role } = payload.data;

    const authenticatedUser: JwtPayload = {
      id,
      email,
      role,
    };

    // Check the current authenticated user's role.
    if (!this.RoleGuard(context, role)) {
      return false;
    }

    // NEW: Required by payment-access.ts.
    request.user = authenticatedUser;

    // EXISTING: Preserve your current application functionality.
    this.setUser(authenticatedUser);

    return true;
  }

  private extractTokenFromHeader(request: Request): string | undefined {
    const authorizationHeader = request.headers.authorization;

    const [type, token] = authorizationHeader?.split(' ') ?? [];

    return type === 'Bearer' ? token : undefined;
  }

  private isPublic(context: ExecutionContext): boolean {
    return this.reflector.getAllAndOverride<boolean>('isPublic', [
      context.getClass(),
      context.getHandler(),
    ]);
  }

  private setUser(payload: JwtPayload): void {
    const { email, id, role } = payload;

    this.userPayloadService.setEmail(email);
    this.userPayloadService.setId(id);
    this.userPayloadService.setRole(role);
  }

  private RoleGuard(
    context: ExecutionContext,
    authenticatedRole: UserRole,
  ): boolean {
    const roles = this.reflector.get<UserRole[]>(Roles, context.getHandler());

    if (!roles || roles.length === 0) {
      return true;
    }

    return roles.some((role) => role === authenticatedRole);
  }
}
