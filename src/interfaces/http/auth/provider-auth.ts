import {
  Inject,
  Injectable,
  SetMetadata,
  type CanActivate,
  type ExecutionContext,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { ApplicationError } from '../../../application/errors';

/**
 * Authentication extension point (see ARCHITECTURE.md §"Authentication").
 *
 * This build ships WITHOUT an identity provider: `AllowAllProviderIdentity` accepts every request.
 * The intended production design plugs a Keycloak/Zitadel-backed implementation of
 * `ProviderIdentityPort` (OAuth2 client-credentials per game provider, JWT verified against the IdP's
 * JWKS) and enforces that the token's provider matches `providerId` in the payload.
 */
export interface ProviderIdentity {
  /** Provider the caller is allowed to act as. `*` = unrestricted (no IdP configured). */
  providerId: string;
  subject: string;
}

export interface ProviderIdentityPort {
  /** Returns undefined when the request carries no valid credentials. */
  resolve(request: Request): Promise<ProviderIdentity | undefined>;
}

export const PROVIDER_IDENTITY = Symbol('ProviderIdentityPort');
export const IS_PUBLIC = 'wagering:isPublic';
/** Marks routes that never require authentication (health checks, metrics). */
export const Public = () => SetMetadata(IS_PUBLIC, true);

/** No-op identity: documented decision, not an oversight. */
export class AllowAllProviderIdentity implements ProviderIdentityPort {
  async resolve(): Promise<ProviderIdentity> {
    return { providerId: '*', subject: 'anonymous' };
  }
}

export class UnauthenticatedError extends ApplicationError {
  readonly code = 'UNAUTHENTICATED';
  readonly category = 'unauthenticated' as const;

  constructor() {
    super('missing or invalid credentials');
  }
}

export class ProviderForbiddenError extends ApplicationError {
  readonly code = 'PROVIDER_FORBIDDEN';
  readonly category = 'forbidden' as const;

  constructor(providerId: string) {
    super(`credentials do not allow acting as provider ${providerId}`);
  }
}

type RequestWithIdentity = Request & { providerIdentity?: ProviderIdentity };

@Injectable()
export class ProviderAuthGuard implements CanActivate {
  constructor(
    @Inject(Reflector) private readonly reflector: Reflector,
    @Inject(PROVIDER_IDENTITY) private readonly identities: ProviderIdentityPort,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, [context.getHandler(), context.getClass()]);
    if (isPublic) {
      return true;
    }
    const request = context.switchToHttp().getRequest<RequestWithIdentity>();
    const identity = await this.identities.resolve(request);
    if (!identity) {
      throw new UnauthenticatedError();
    }
    request.providerIdentity = identity;
    return true;
  }
}

/** Domain-level check that stays valid once a real IdP is plugged in. */
export function assertActsAsProvider(request: Request, providerId: string): void {
  const identity = (request as RequestWithIdentity).providerIdentity;
  if (identity && identity.providerId !== '*' && identity.providerId !== providerId) {
    throw new ProviderForbiddenError(providerId);
  }
}
