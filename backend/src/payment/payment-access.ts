import { BadRequestException, ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { UserRole } from '../users/entities/abstract.user.entity';

export type AuthRequest = { user?: { id?: string; role?: UserRole } };
export function actor(req: AuthRequest) {
  const user = req.user;
  if (!user?.id || !user.role) throw new UnauthorizedException('Authenticated identity missing');
  if (![UserRole.USER, UserRole.BUSINESS_ADMIN, UserRole.ADMIN, UserRole.ROOT].includes(user.role))
    throw new ForbiddenException();
  return { id: user.id, role: user.role };
}
export function admin(req: AuthRequest) {
  const user = actor(req);
  if (![UserRole.ADMIN, UserRole.ROOT].includes(user.role)) throw new ForbiddenException();
  return user;
}
export function own(req: AuthRequest, requested: string) {
  const user = actor(req);
  if (user.id !== requested) throw new ForbiddenException('Identity mismatch');
  return user;
}
export function page(limit: unknown, offset: unknown) {
  const l = limit == null ? 20 : Number(limit);
  const o = offset == null ? 0 : Number(offset);
  if (!Number.isSafeInteger(l) || l < 1 || l > 100 || !Number.isSafeInteger(o) || o < 0)
    throw new BadRequestException('Invalid pagination');
  return { limit: l, offset: o };
}
