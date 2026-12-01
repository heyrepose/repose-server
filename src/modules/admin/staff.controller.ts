import {
  Body,
  Controller,
  Delete,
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
import { PERMISSION_GROUPS } from './admin.permissions';
import {
  CreateStaffDto,
  RoleDto,
  StaffQueryDto,
  UpdateStaffDto,
  UpdateStaffStatusDto,
} from './dto/staff.dto';
import { StaffOnly, SuperAdminOnly } from './permission.guard';
import { StaffService } from './staff.service';

/** Managing staff and roles belongs to Super Admins alone. */
@ApiTags('admin staff')
@ApiBearerAuth()
@StaffOnly()
@Controller('admin')
export class StaffController {
  constructor(private readonly staff: StaffService) {}

  @SuperAdminOnly()
  @Get('staff')
  list(@Query() query: StaffQueryDto) {
    return this.staff.list(query);
  }

  @SuperAdminOnly()
  @Post('staff')
  create(@Body() dto: CreateStaffDto, @CurrentUser('id') actorId: string) {
    return this.staff.create(dto, actorId);
  }

  @SuperAdminOnly()
  @Get('staff/:id')
  get(@Param('id', ParseUUIDPipe) id: string) {
    return this.staff.get(id);
  }

  @SuperAdminOnly()
  @Patch('staff/:id')
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateStaffDto,
    @CurrentUser('id') actorId: string,
  ) {
    return this.staff.update(id, dto, actorId);
  }

  @SuperAdminOnly()
  @Patch('staff/:id/status')
  setStatus(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateStaffStatusDto,
    @CurrentUser('id') actorId: string,
  ) {
    return this.staff.setStatus(id, dto.status, actorId);
  }

  @SuperAdminOnly()
  @Post('staff/:id/reset-password')
  @HttpCode(200)
  resetPassword(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser('id') actorId: string,
  ) {
    return this.staff.resetPassword(id, actorId);
  }

  @SuperAdminOnly()
  @Post('staff/:id/logout')
  @HttpCode(204)
  signOut(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser('id') actorId: string,
  ): Promise<void> {
    return this.staff.signOut(id, actorId);
  }

  @SuperAdminOnly()
  @Get('permissions')
  permissions() {
    return PERMISSION_GROUPS;
  }

  @SuperAdminOnly()
  @Get('roles')
  listRoles() {
    return this.staff.listRoles();
  }

  @SuperAdminOnly()
  @Post('roles')
  createRole(@Body() dto: RoleDto, @CurrentUser('id') actorId: string) {
    return this.staff.createRole(dto, actorId);
  }

  @SuperAdminOnly()
  @Patch('roles/:id')
  updateRole(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RoleDto,
    @CurrentUser('id') actorId: string,
  ) {
    return this.staff.updateRole(id, dto, actorId);
  }

  @SuperAdminOnly()
  @Delete('roles/:id')
  @HttpCode(204)
  deleteRole(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser('id') actorId: string,
  ): Promise<void> {
    return this.staff.deleteRole(id, actorId);
  }
}
