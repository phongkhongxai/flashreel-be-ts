import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import type { AuthenticatedRequest } from './access.guard.js';
import { AuthError } from './auth-error.js';
import { PrismaService } from '../../infrastructure/database/prisma.service.js';

@Injectable()
export class AdminGuard implements CanActivate {
  constructor(private readonly db: PrismaService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<AuthenticatedRequest>();
    if (!req.principal?.scope?.split(' ').includes('ROLE_ADMIN'))
      throw new AuthError(1007, 'You do not have permission', 403);
    const role = await this.db.userRole.findFirst({
      where: {
        userId: req.principal.userId,
        roleId: 'ADMIN',
        user: { enabled: true, locked: false, accountStatus: 'ACTIVE' },
      },
      select: { roleId: true },
    });
    if (!role) throw new AuthError(1007, 'You do not have permission', 403);
    return true;
  }
}
