import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { AdminActivityService } from './admin-activity.service';
import { AdminFinanceService } from './admin-finance.service';
import { AdminOrdersService } from './admin-orders.service';
import type { StaffPrincipal } from './admin.permissions';
import { AdminService } from './admin.service';
import {
  AdminListingsQueryDto,
  AdminOrdersQueryDto,
  AdminReportsQueryDto,
  AdminUsersQueryDto,
  FinanceQueryDto,
  ModerateListingDto,
  ResolveDisputeDto,
  UpdateCategoryAdminDto,
  UpdateUserStatusDto,
} from './dto/admin.dto';
import { OwnAccount, Permission, StaffOnly } from './permission.guard';
import { StaffAuthService } from './staff-auth.service';

/** Employees only; each route names the permission it needs. */
@ApiTags('admin')
@ApiBearerAuth()
@StaffOnly()
@Controller('admin')
export class AdminController {
  constructor(
    private readonly admin: AdminService,
    private readonly orders: AdminOrdersService,
    private readonly finance: AdminFinanceService,
    private readonly activity: AdminActivityService,
    private readonly staffAuth: StaffAuthService,
  ) {}

  @OwnAccount()
  @Get('me')
  me(@CurrentUser('id') id: string) {
    return this.staffAuth.me(id);
  }

  @Permission('dashboard:view')
  @Get('dashboard')
  dashboard(@CurrentUser() staff: StaffPrincipal) {
    return this.admin.dashboard(staff);
  }

  @Permission('customers:view')
  @Get('users')
  listUsers(
    @Query() query: AdminUsersQueryDto,
    @CurrentUser() staff: StaffPrincipal,
  ) {
    return this.admin.listUsers(query, staff);
  }

  @Permission('customers:view')
  @Get('users/:id')
  getUser(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() staff: StaffPrincipal,
  ) {
    return this.admin.getUser(id, staff);
  }

  @Permission('customers:suspend')
  @Patch('users/:id/status')
  updateUserStatus(
    @CurrentUser() staff: StaffPrincipal,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateUserStatusDto,
  ) {
    return this.admin.updateUserStatus(id, dto, staff);
  }

  @Permission('listings:view')
  @Get('listings')
  listListings(@Query() query: AdminListingsQueryDto) {
    return this.admin.listListings(query);
  }

  @Permission('listings:moderate')
  @Get('reports')
  listReports(@Query() query: AdminReportsQueryDto) {
    return this.admin.listReports(query);
  }

  @Permission('listings:moderate')
  @Get('reports/count')
  countReports() {
    return this.admin.countReportsForReview();
  }

  @Permission('listings:moderate')
  @Patch('listings/:id/moderate')
  moderateListing(
    @CurrentUser('id') actorId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ModerateListingDto,
  ) {
    return this.admin.moderateListing(id, dto, actorId);
  }

  @Permission('categories:manage')
  @Get('categories')
  listCategories() {
    return this.admin.listCategories();
  }

  @Permission('categories:manage')
  @Patch('categories/:id')
  updateCategory(
    @CurrentUser('id') actorId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateCategoryAdminDto,
  ) {
    return this.admin.updateCategory(id, dto, actorId);
  }

  @Permission('orders:view')
  @Get('orders')
  listOrders(@Query() query: AdminOrdersQueryDto) {
    return this.orders.list(query);
  }

  @Permission('orders:view')
  @Get('orders/:id')
  getOrder(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() staff: StaffPrincipal,
  ) {
    return this.orders.detail(id, staff);
  }

  @Permission('disputes:resolve')
  @Post('orders/:id/resolve-dispute')
  @HttpCode(200)
  resolveDispute(
    @CurrentUser() staff: StaffPrincipal,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ResolveDisputeDto,
  ) {
    return this.orders.resolveDispute(id, staff, dto);
  }

  @Permission('finance:view')
  @Get('finance/summary')
  financeSummary(@Query() query: FinanceQueryDto) {
    return this.finance.summary(query);
  }

  @Permission('finance:export')
  @Get('finance/export')
  financeExport(
    @Query() query: FinanceQueryDto,
    @CurrentUser('id') actorId: string,
  ) {
    return this.finance.export(query, actorId);
  }

  @Permission('activity:view')
  @Get('activity')
  listActivity(@Query() query: AdminReportsQueryDto) {
    return this.activity.list(query);
  }
}
