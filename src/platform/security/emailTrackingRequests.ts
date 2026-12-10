/**
 * Email click-tracking links are never requested (owner decision, 10 Dec). A link in an alert email that goes
 * through an email service provider's click-redirect host is requested only by the tracker's own redirect, and a
 * request to it tells the sender that the mail was opened and clicked. So no workflow requests one, on the first
 * hop or on any redirect hop. This is the one list of those hosts and the guard every outbound read of a link
 * from outside asks, next to the LinkedIn guard. It is not a dependency: no caller can switch it off.
 *
 * The list is explicit. Each entry is a domain that an email service provider owns and uses for click
 * redirects; the entry and every subdomain of it are refused. An employer's own domain is never listed, so a
 * provider's customer-branded click domain (a CNAME on the employer's or a mailer's domain) cannot be told
 * apart here; only the provider-owned hosts are refused.
 *
 * Decoding a link's own query string without any request (google.com/url, Outlook safelinks) is not covered
 * here: the decoded target is checked like any other URL. A tracking link is never unwrapped by decoding.
 */
export const EMAIL_TRACKING_DOMAINS: readonly string[] = [
  // Amazon SES click tracking; observed production shape: <id>.r.ap-southeast-1.awstrack.me
  "awstrack.me",
  // Twilio SendGrid (ct.sendgrid.net, u<id>.ct.sendgrid.net)
  "sendgrid.net",
  // Mailchimp (click.<id>.list-manage.com, <list>.list-manage.com/track/click)
  "list-manage.com",
  // Mandrill (Mailchimp Transactional): mandrillapp.com/track/click/...
  "mandrillapp.com",
  // SparkPost
  "sparkpostmail.com",
  // Mailgun's own click host
  "mailgun.org",
  // HubSpot tracked links and email links
  "hubspotlinks.com",
  "hubspotemail.net",
  // Mailjet
  "mjt.lu",
  // Brevo (Sendinblue)
  "sendibt2.com",
  "sendibt3.com",
  // Constant Contact
  "rs6.net",
  // Salesforce Marketing Cloud
  "exct.net",
  // Campaign Monitor
  "createsend.com",
  // Customer.io
  "customeriomail.com",
];

export function isEmailTrackingHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.+$/, "");
  return EMAIL_TRACKING_DOMAINS.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

/** False for a value that is not an absolute URL: there is nothing to request. */
export function isEmailTrackingUrl(value: string | URL): boolean {
  try {
    return isEmailTrackingHostname(new URL(value).hostname);
  } catch {
    return false;
  }
}

export class EmailTrackingRequestRefusedError extends Error {
  constructor() {
    // No URL in the message: a tracking link carries the recipient's identity.
    super("An email click-tracking URL is never requested automatically.");
    this.name = "EmailTrackingRequestRefusedError";
  }
}

export function refuseEmailTrackingRequest(url: string | URL): void {
  if (isEmailTrackingUrl(url)) throw new EmailTrackingRequestRefusedError();
}
