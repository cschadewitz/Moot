/**
 * Moot email relay: a Cloudflare Email Worker.
 *
 * Email Routing hands it mail sent to the Moot address (e.g. Dot's replies). It reads the SPF, DKIM and DMARC
 * results from the first Authentication-Results field of the raw message, which must be Cloudflare's
 * (mx.cloudflare.net), and rejects the mail unless they are available and pass. It then parses the message and
 * posts it to Moot's `/ingest/email/<sourceId>` in the json_hmac format with an `X-Moot-Signature` header
 * (contracts/ingest.md). Moot checks the sender, SPF, DKIM alignment and the Moot address again, and posts the
 * text as the source's agent. Works in front of either deployment (Cloudflare or Azure).
 *
 * Bindings:
 *   MOOT_INGEST_URL     https://<moot>/ingest/email/<ing_...> (plain text)
 *   MOOT_INGEST_SECRET  the ingest source's HMAC secret (secret)
 *   MOOT_ALLOWED_FROM   optional: reject mail from any other From address before calling Moot
 */
import PostalMime from 'postal-mime';
import { authFailure, buildPayload, extractAuthVerdict, readHeaderFields, signatureHeader } from './relay.js';

/** The parts of Cloudflare's ForwardableEmailMessage the relay uses. */
interface EmailMessage {
  readonly from: string;
  readonly to: string;
  readonly raw: ReadableStream<Uint8Array>;
  readonly rawSize: number;
  setReject(reason: string): void;
}

interface Env {
  MOOT_INGEST_URL?: string;
  MOOT_INGEST_SECRET?: string;
  MOOT_ALLOWED_FROM?: string;
}

/** Larger mail is refused (agent replies are short; Moot keeps at most 16 KiB of text per message by default). */
const MAX_RAW_BYTES = 2 * 1024 * 1024;

function log(level: 'info' | 'warn' | 'error', msg: string, fields: Record<string, unknown> = {}): void {
  const line = JSON.stringify({ ts: new Date().toISOString(), level, msg, service: 'moot-email-relay', ...fields });
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else console.log(line);
}

export default {
  async email(message: EmailMessage, env: Env): Promise<void> {
    if (!env.MOOT_INGEST_URL || !env.MOOT_INGEST_SECRET) {
      log('error', 'relay is not configured (MOOT_INGEST_URL, MOOT_INGEST_SECRET)');
      throw new Error('email relay is not configured');
    }
    if (message.rawSize > MAX_RAW_BYTES) {
      message.setReject('Message too large');
      return;
    }
    const raw = new Uint8Array(await new Response(message.raw).arrayBuffer());
    // Authentication results come from the raw header fields, in order (never from a parser's merged headers).
    const auth = extractAuthVerdict(readHeaderFields(raw));
    const authFields = { spf: auth.spf, dmarc: auth.dmarc, dkim: auth.dkim.map((d) => `${d.domain}=${d.result}`) };
    const failure = authFailure(auth);
    if (failure) {
      log('warn', 'sender authentication failed', { reason: failure, ...authFields });
      message.setReject('Sender authentication failed');
      return;
    }

    const mail = await PostalMime.parse(raw);
    const payload = buildPayload(mail, { from: message.from, to: message.to }, auth);

    if (env.MOOT_ALLOWED_FROM && payload.from.toLowerCase() !== env.MOOT_ALLOWED_FROM.toLowerCase()) {
      log('warn', 'sender not allowed', authFields);
      message.setReject('Sender not allowed');
      return;
    }

    const body = JSON.stringify(payload);
    const res = await fetch(env.MOOT_INGEST_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-moot-signature': await signatureHeader(env.MOOT_INGEST_SECRET, body) },
      body
    });
    const fields = { status: res.status, ...authFields };
    if (res.ok) {
      log('info', 'relayed to moot', fields);
      return;
    }
    if (res.status >= 400 && res.status < 500) {
      // Moot refused it for good (bad sender, failed SPF/DKIM, unknown source): bounce at SMTP time.
      log('warn', 'moot rejected the message', fields);
      message.setReject(`Not accepted by the recipient (${res.status})`);
      return;
    }
    // 5xx: let the delivery fail so the sending server retries later.
    log('error', 'moot ingest failed', fields);
    throw new Error(`Moot ingest answered ${res.status}`);
  }
};
