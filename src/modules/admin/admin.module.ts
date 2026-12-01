import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { OrdersModule } from '../orders/orders.module';
import { AdminActivityService } from './admin-activity.service';
import { AdminFinanceService } from './admin-finance.service';
import { AdminOrdersService } from './admin-orders.service';
import { AdminController } from './admin.controller';
import { PermissionGuard } from './permission.guard';
import { StaffAuthController, StaffPasswordController } from './staff-auth.controller';
import { StaffAuthService } from './staff-auth.service';
import { StaffJwtStrategy } from './staff-jwt.strategy';
import { StaffController } from './staff.controller';
import { StaffService } from './staff.service';
import { AdminService } from './admin.service';

@Module({
  imports: [AuthModule, NotificationsModule, OrdersModule],
  controllers: [
    StaffAuthController,
    StaffPasswordController,
    StaffController,
    AdminController,
  ],
  providers: [
    AdminService,
    AdminOrdersService,
    AdminFinanceService,
    AdminActivityService,
    PermissionGuard,
    StaffAuthService,
    StaffService,
    StaffJwtStrategy,
  ],
})
export class AdminModule {}
