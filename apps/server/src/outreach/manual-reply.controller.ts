import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Req,
  UseGuards,
} from "@nestjs/common";
import type { Request } from "express";
import type { z } from "zod";
import { OwnsRequestIdempotency } from "../shared/idempotency.interceptor.js";
import { TenantGuard } from "../tenant/tenant.guard.js";
import { AdminGuard } from "../tenant/admin.guard.js";
import { ManualReplyService } from "./manual-reply.service.js";
import { editSchema, actionSchema, sendActionSchema, decisionSchema, type Command } from "./manual-reply.types.js";

function parse<T extends z.ZodTypeAny>(schema: T, raw: unknown): z.infer<T> {
  const result = schema.safeParse(raw);
  if (!result.success)
    throw new BadRequestException({
      error: { code: "INVALID_MANUAL_REPLY", message: "请检查回信参数" },
    });
  return result.data;
}
@Controller("api/outreach/replies/:replyId/reply-draft")
@UseGuards(TenantGuard, AdminGuard)
export class ManualReplyController {
  constructor(private readonly service: ManualReplyService) {}
  private async run(req: Request, id: string, cmd: Command) {
    const actor = req.tenant!;
    const result = await this.service.act(actor, id.toLowerCase(), cmd);
    return { data: { ...result, approvalRequired: this.service.approvalRequired } };
  }
  @Get()
  @Header("Cache-Control", "private, no-store")
  read(@Req() req: Request, @Param("replyId", ParseUUIDPipe) id: string) {
    return this.run(req, id, { kind: "read" });
  }
  @Put()
  @OwnsRequestIdempotency()
  @Header("Cache-Control", "private, no-store")
  edit(@Req() req: Request, @Param("replyId", ParseUUIDPipe) id: string, @Body() raw: unknown) {
    return this.run(req, id, { kind: "edit", ...parse(editSchema, raw) });
  }
  @Post("submit")
  @HttpCode(200)
  @OwnsRequestIdempotency()
  @Header("Cache-Control", "private, no-store")
  submit(@Req() req: Request, @Param("replyId", ParseUUIDPipe) id: string, @Body() raw: unknown) {
    return this.run(req, id, { kind: "submit", ...parse(actionSchema, raw) });
  }
  @Post("approvals/:approvalId/decide")
  @HttpCode(200)
  @OwnsRequestIdempotency()
  @Header("Cache-Control", "private, no-store")
  decide(
    @Req() req: Request,
    @Param("replyId", ParseUUIDPipe) id: string,
    @Param("approvalId", ParseUUIDPipe) approvalId: string,
    @Body() raw: unknown,
  ) {
    return this.run(req, id, {
      kind: "decide",
      approvalId: approvalId.toLowerCase(),
      ...parse(decisionSchema, raw),
    });
  }
  @Post("send")
  @HttpCode(202)
  @OwnsRequestIdempotency()
  @Header("Cache-Control", "private, no-store")
  send(@Req() req: Request, @Param("replyId", ParseUUIDPipe) id: string, @Body() raw: unknown) {
    return this.run(req, id, { kind: "send", ...parse(sendActionSchema, raw) });
  }
}
