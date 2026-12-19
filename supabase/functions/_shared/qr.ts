import { createHmac } from 'node:crypto';

/**
 * Generate a QR token payload (string) that can be signed.
 * This is just a simple concatenation of event_id and holder_name.
 * In production, you would embed more data and possibly a timestamp.
 */
export function generateQrPayload(eventId: string, holderName: string): string {
  return `${eventId}|${holderName}`;
}

/**
 * Sign the payload using HMAC-SHA256 with the secret.
 * Returns the signature as a base64 string.
 */
export function signQrToken(secret: string, payload: string): string {
  const encoder = new TextEncoder();
  const key = encoder.encode(secret);
  const hmac = createHmac('sha256', key);
  hmac.update(encoder.encode(payload));
  return hmac.digest('base64');
}

/**
 * Generate a signed QR token.
 * @param eventId - UUID of the event
 * @param holderName - Full name of the ticket holder
 * @param secret - QR_SIGNING_SECRET environment variable
 * @returns {qr_token: string, qr_signature: string}
 */
export function generateQrToken(eventId: string, holderName: string, secret: string): { qr_token: string; qr_signature: string } {
  const payload = generateQrPayload(eventId, holderName);
  const signature = signQrToken(secret, payload);
  return { qr_token: payload, qr_signature: signature };
}