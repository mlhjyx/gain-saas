import {
  Body,
  Controller,
  Get,
  Header,
  Headers,
  HttpCode,
  Inject,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  UseGuards,
} from "@nestjs/common";
import type { Request } from "express";
import { OwnsRequestIdempotency } from "../shared/idempotency.interceptor.js";
import { AdminGuard } from "../tenant/admin.guard.js";
import { TenantGuard } from "../tenant/tenant.guard.js";
import { MailCommunicationService } from "./mail-communication.service.js";

@Controller("api/outreach")
@UseGuards(TenantGuard)
export class MailCommunicationController {
  constructor(@Inject(MailCommunicationService) private readonly mail: MailCommunicationService) {}

  @Post("ai/localize")
  @HttpCode(200)
  @UseGuards(AdminGuard)
  @OwnsRequestIdempotency()
  @Header("Cache-Control", "private, no-store")
  async localize(@Req() req: Request, @Body() body: unknown) {
    return { data: await this.mail.localize(req.tenant!, body) };
  }

  @Get("replies/:replyId/ai-source")
  @Header("Cache-Control", "private, no-store")
  async source(@Req() req: Request, @Param("replyId", ParseUUIDPipe) id: string) {
    return { data: await this.mail.source(req.tenant!, id) };
  }

  @Post("replies/:replyId/ai-analysis")
  @HttpCode(200)
  @OwnsRequestIdempotency()
  @Header("Cache-Control", "private, no-store")
  async analysis(
    @Req() req: Request,
    @Param("replyId", ParseUUIDPipe) id: string,
    @Body() body: unknown,
  ) {
    return { data: await this.mail.analysis(req.tenant!, id, body) };
  }

  @Post("replies/:replyId/ai-reply-draft")
  @HttpCode(200)
  @UseGuards(AdminGuard)
  @OwnsRequestIdempotency()
  @Header("Cache-Control", "private, no-store")
  async draft(
    @Req() req: Request,
    @Param("replyId", ParseUUIDPipe) id: string,
    @Body() body: unknown,
    @Headers("x-communication-locale") locale?: string,
  ) {
    return { data: await this.mail.draft(req.tenant!, id, body, locale) };
  }
}
