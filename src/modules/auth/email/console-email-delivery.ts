import { Injectable, Logger } from '@nestjs/common';
import type { EmailDeliveryProvider, OutgoingEmail } from './email-delivery.interface';

/**
 * MVP email delivery: logs the message (including the verification / reset link)
 * to the API terminal. Mirrors ConsoleOtpDelivery — replace with a real provider
 * before launch; never enable in production with real users.
 */
@Injectable()
export class ConsoleEmailDelivery implements EmailDeliveryProvider {
  private readonly logger = new Logger('Email');

  async send(email: OutgoingEmail): Promise<void> {
    this.logger.log(`[EMAIL] to=${email.to} subject="${email.subject}"\n${email.text}`);
  }
}
