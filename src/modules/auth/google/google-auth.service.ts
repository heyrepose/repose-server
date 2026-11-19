import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OAuth2Client } from 'google-auth-library';
import type { AppConfig } from '../../../config/configuration';
import {
  GoogleEmailUnverifiedException,
  GoogleNotConfiguredException,
  GoogleTokenInvalidException,
} from '../auth.errors';

export interface GoogleIdentity {
  /** Stable Google account id — the only safe key to link accounts on. */
  sub: string;
  email: string;
  name?: string;
  picture?: string;
}

/**
 * Verifies a Google Identity Services ID token (the `credential` the web/mobile button
 * returns): signature, expiry, issuer and that it was minted for OUR client id.
 */
@Injectable()
export class GoogleAuthService {
  private readonly logger = new Logger(GoogleAuthService.name);
  private client?: OAuth2Client;

  constructor(private readonly config: ConfigService<AppConfig, true>) {}

  private get clientId(): string | undefined {
    return this.config.get('GOOGLE_CLIENT_ID', { infer: true })?.trim() || undefined;
  }

  async verify(credential: string): Promise<GoogleIdentity> {
    const clientId = this.clientId;
    if (!clientId) throw new GoogleNotConfiguredException();

    this.client ??= new OAuth2Client(clientId);
    let payload;
    try {
      const ticket = await this.client.verifyIdToken({ idToken: credential, audience: clientId });
      payload = ticket.getPayload();
    } catch (e) {
      this.logger.warn(`Google ID token rejected: ${(e as Error).message}`);
      throw new GoogleTokenInvalidException();
    }

    if (!payload?.sub || !payload.email) throw new GoogleTokenInvalidException();
    // Google only vouches for control of the inbox when this is true; linking on an
    // unverified address would let someone claim another person's email.
    if (payload.email_verified !== true) throw new GoogleEmailUnverifiedException();

    return {
      sub: payload.sub,
      email: payload.email,
      name: payload.name,
      picture: payload.picture,
    };
  }
}
