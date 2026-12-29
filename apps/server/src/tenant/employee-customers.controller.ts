import { Controller, Get, Header, Param, Req, Res, UseGuards } from '@nestjs/common';
import type { Request, Response } from 'express';
import { TenantGuard } from './tenant.guard.js';
import { requireEmployeeAvatarSameOrigin } from './employee-contact-avatars.js';
import { customerId, rejectCustomer } from './employee-customer-access.js';
import { customerQuery, EmployeeCustomersService } from './employee-customers.service.js';

const noCache = () => Header('Cache-Control', 'private, no-store');
function invalid(): never {
  return rejectCustomer('VALIDATION_ERROR');
}
export function employeeCustomerParams(req: Request, list = false) {
  // Parse the original URL once. No nested objects, duplicate query keys or
  // discarded body fields can influence the authorized request.
  const raw = req.originalUrl;
  if (
    req.method !== 'GET' ||
    req.headers['transfer-encoding'] ||
    (req.headers['content-length'] !== undefined && req.headers['content-length'] !== '0') ||
    req.body !== undefined ||
    raw.includes('#')
  )
    invalid();
  const split = raw.indexOf('?');
  if (split < 0) return {};
  if (!list) invalid();
  const args = raw.slice(split + 1);
  try {
    decodeURIComponent(args);
  } catch {
    invalid();
  }
  const params = new URLSearchParams(args);
  if (
    args.startsWith('?') ||
    args.split('&').length !== params.size ||
    [...params.keys()].some((k) => params.getAll(k).length !== 1)
  )
    invalid();
  return Object.fromEntries(params);
}
function objectId(id: string) {
  const parsed = customerId.safeParse(id);
  return parsed.success ? parsed.data : invalid();
}

@UseGuards(TenantGuard)
@Controller('api/employees/customers')
export class EmployeeCustomersController {
  constructor(private readonly service: EmployeeCustomersService) {}

  @Get()
  @noCache()
  list(@Req() req: Request) {
    const query = customerQuery.safeParse(employeeCustomerParams(req, true));
    if (!query.success) invalid();
    return this.service.list(req.tenant!, query.data);
  }

  @Get(':leadId')
  @noCache()
  detail(@Req() req: Request, @Param('leadId') leadId: string) {
    employeeCustomerParams(req);
    return this.service.get(req.tenant!, objectId(leadId));
  }

  @Get(':leadId/deliveries/:qualifiedLeadId')
  @noCache()
  delivery(
    @Req() req: Request,
    @Param('leadId') leadId: string,
    @Param('qualifiedLeadId') qualifiedLeadId: string,
  ) {
    employeeCustomerParams(req);
    return this.service.get(req.tenant!, objectId(leadId), objectId(qualifiedLeadId));
  }

  @Get(':leadId/deliveries/:qualifiedLeadId/contacts')
  @noCache()
  contacts(
    @Req() req: Request,
    @Param('leadId') leadId: string,
    @Param('qualifiedLeadId') qualifiedLeadId: string,
  ) {
    employeeCustomerParams(req);
    return this.service.get(req.tenant!, objectId(leadId), objectId(qualifiedLeadId), true);
  }

  @Get(':leadId/contact-avatars')
  @noCache()
  @Header('X-Content-Type-Options', 'nosniff')
  contactAvatars(@Req() req: Request, @Param('leadId') leadId: string) {
    requireEmployeeAvatarSameOrigin(req);
    employeeCustomerParams(req);
    return this.service.listContactAvatars(req.tenant!, objectId(leadId));
  }

  @Get(':leadId/deliveries/:qualifiedLeadId/contact-avatars/:contactId/:contactPointId/:version')
  @noCache()
  @Header('X-Content-Type-Options', 'nosniff')
  async contactAvatarImage(
    @Req() req: Request,
    @Res() res: Response,
    @Param('leadId') leadId: string,
    @Param('qualifiedLeadId') qualifiedLeadId: string,
    @Param('contactId') contactId: string,
    @Param('contactPointId') contactPointId: string,
    @Param('version') version: string,
  ): Promise<void> {
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    requireEmployeeAvatarSameOrigin(req);
    employeeCustomerParams(req);
    const image = await this.service.getContactAvatarImage(
      req.tenant!,
      objectId(leadId),
      objectId(qualifiedLeadId),
      objectId(contactId),
      objectId(contactPointId),
      objectId(version),
    );
    res.status(200);
    res.setHeader('Content-Type', image.contentType);
    res.setHeader('Content-Length', String(image.bytes.length));
    res.end(image.bytes);
  }
}
