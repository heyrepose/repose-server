export interface OutgoingEmail {
  to: string;
  subject: string;
  /** Plain-text body. Links are absolute URLs into the web app. */
  text: string;
}

export interface EmailDeliveryProvider {
  send(email: OutgoingEmail): Promise<void>;
}

/** DI token — swap the console mock for SES / Resend / SendGrid without touching callers. */
export const EMAIL_DELIVERY = Symbol('EMAIL_DELIVERY');
