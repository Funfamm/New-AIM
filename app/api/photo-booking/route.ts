/**
 * POST /api/photo-booking
 *
 * Public booking request from the photo-shoot price page (/photo-shoots/estimate,
 * a static page served by the aim-studio-front project through Project Routes).
 *   1. Emails the booking to the studio inbox (CONTACT_FORM type).
 *   2. If the client gave an email, sends them a confirmation (we reply within 24 hours).
 *
 * Both emails use the AIM Studio email design (light card + logo signature, the
 * same signature as mail sent from the studio inbox), not the dark account-email
 * shell: booking clients have no account on the site.
 *
 * Abuse limits: honeypot field, per-IP / per-phone / per-recipient rate limits,
 * strict field lengths, HTML-escaped output. Nothing is stored in the database.
 * The client also texts or WhatsApps the booking to us from their own phone,
 * so a failed email never loses a booking.
 */

import { NextResponse } from "next/server";
import { sendEmail } from "@/lib/email";
import { rateLimit } from "@/lib/rate-limit";
import { getClientIpHash } from "@/lib/request-ip";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const STUDIO_INBOX = "aimstudio@impactaistudio.com";
const DEPOSIT_LINK = "https://square.link/u/028YjM7X";
const HOUR = 60 * 60 * 1000;
const SITE = "https://impactaistudio.com";
const LOGO_URL = `${SITE}/brand/aim-studio-signature.png`;

const ALLOWED_ORIGINS = new Set([
  "https://impactaistudio.com",
  "https://www.impactaistudio.com",
  "https://aim-studio-front.vercel.app",
]);

const LIMITS = {
  name: 80, phone: 30, email: 120, addr: 200, date: 40, note: 600,
  total: 40, meta: 120, deposit: 20, reach: 20, lines: 1200,
} as const;
type Field = keyof typeof LIMITS;

function corsHeaders(origin: string | null): Record<string, string> {
  const h: Record<string, string> = { "Cache-Control": "no-store", Vary: "Origin" };
  if (origin && ALLOWED_ORIGINS.has(origin)) {
    h["Access-Control-Allow-Origin"] = origin;
    h["Access-Control-Allow-Methods"] = "POST, OPTIONS";
    h["Access-Control-Allow-Headers"] = "content-type";
  }
  return h;
}

function clean(v: unknown, max: number): string {
  return String(v ?? "")
    .replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, "")
    .trim()
    .slice(0, max);
}

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string);
}

function row(k: string, v: string): string {
  if (!v) return "";
  return `<tr><td style="padding:6px 16px 6px 0;color:#6A6553;font-size:14px;line-height:20px;vertical-align:top;white-space:nowrap">${esc(k)}</td>`
    + `<td style="padding:6px 0;color:#1E2419;font-size:14px;line-height:20px;vertical-align:top">${esc(v).replace(/\n/g, "<br>")}</td></tr>`;
}

// The AIM Studio signature: logo, gold rule, contact lines. Mirrors the Outlook
// signature on the studio inbox so site mail and hand-written mail look the same.
const SIGNATURE =
  `<table cellpadding="0" cellspacing="0" border="0" role="presentation" style="border-collapse:collapse;margin-top:28px;font-family:Arial,Helvetica,sans-serif">`
  + `<tr><td style="padding:0 12px 0 0;vertical-align:middle">`
  + `<a href="${SITE}" style="text-decoration:none"><img src="${LOGO_URL}" width="72" height="72" alt="AIM Studio" style="display:block;border:0;width:72px;height:72px"></a></td>`
  + `<td style="border-left:3px solid #C9A227;padding:2px 0 2px 12px;vertical-align:middle">`
  + `<div style="font-size:17px;line-height:22px;font-weight:bold;color:#1E2419">AIM Studio</div>`
  + `<div style="font-size:12px;line-height:18px;color:#6A6553">Photo&nbsp;&middot;&nbsp;Video&nbsp;&middot;&nbsp;Films</div>`
  + `<div style="font-size:13px;line-height:20px;padding-top:6px">`
  + `<a href="mailto:${STUDIO_INBOX}" style="color:#1E2419;text-decoration:none">${STUDIO_INBOX}</a></div>`
  + `<div style="font-size:13px;line-height:20px"><a href="tel:+18484665005" style="color:#1E2419;text-decoration:none">848-466-5005</a></div>`
  + `<div style="font-size:13px;line-height:20px"><a href="${SITE}" style="color:#9A7300;text-decoration:none;font-weight:bold">impactaistudio.com</a></div>`
  + `</td></tr></table>`;

/** Light card on a warm page, body text in the studio's ink colour, signature last. */
function bookingEmail(title: string, bodyHtml: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="color-scheme" content="light">
  <meta name="supported-color-schemes" content="light">
  <title>${esc(title)}</title>
</head>
<body style="margin:0;padding:0;background:#f1efe9;font-family:Arial,Helvetica,sans-serif;color:#1E2419;">
  <table width="100%" cellpadding="0" cellspacing="0" border="0" role="presentation" style="background:#f1efe9;">
    <tr><td align="center" style="padding:24px 12px;">
      <table width="100%" cellpadding="0" cellspacing="0" border="0" role="presentation" style="max-width:600px;background:#ffffff;border-radius:12px;">
        <tr><td style="padding:26px 20px 28px;font-family:Arial,Helvetica,sans-serif;font-size:16px;line-height:25px;color:#1E2419;">
          ${bodyHtml}
          ${SIGNATURE}
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;
}

const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,100}\.[a-z]{2,}$/i;

export async function OPTIONS(req: Request) {
  return new NextResponse(null, { status: 204, headers: corsHeaders(req.headers.get("origin")) });
}

export async function POST(req: Request) {
  const headers = corsHeaders(req.headers.get("origin"));
  const reply = (body: Record<string, unknown>, status = 200) => NextResponse.json(body, { status, headers });

  let raw: unknown;
  try {
    raw = JSON.parse(await req.text());
  } catch {
    return reply({ error: "Bad request" }, 400);
  }
  if (!raw || typeof raw !== "object") return reply({ error: "Bad request" }, 400);
  const b = raw as Record<string, unknown>;

  // Honeypot: a hidden field real people never fill. Pretend success.
  if (clean(b.website, 200)) return reply({ ok: true });

  const f = {} as Record<Field, string>;
  for (const k of Object.keys(LIMITS) as Field[]) f[k] = clean(b[k], LIMITS[k]);
  if (!f.name || !f.phone || !f.addr || !f.date) return reply({ error: "Missing details" }, 400);
  const email = EMAIL_RE.test(f.email) ? f.email.toLowerCase() : "";
  const reach = f.reach === "whatsapp" ? "WhatsApp" : "Text message";

  const phoneKey = f.phone.replace(/\D/g, "") || f.phone;
  const rlIp    = rateLimit(`photo-booking-ip:${await getClientIpHash()}`, 5, HOUR);
  const rlPhone = rateLimit(`photo-booking-phone:${phoneKey}`, 3, HOUR);
  if (!rlIp.allowed || !rlPhone.allowed) return reply({ error: "Too many bookings. Please text us instead." }, 429);

  const details =
    `<table cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;font-family:Arial,Helvetica,sans-serif">`
    + row("Name", f.name) + row("Phone", f.phone)
    + row("Email", email || "None given: contact by phone")
    + row("Reach them by", reach) + row("Date", f.date) + row("Location", f.addr)
    + row("Estimate", f.total + (f.meta ? ` (${f.meta})` : "")) + row("Deposit (30%)", f.deposit)
    + row("Shoot", f.lines) + row("Notes", f.note)
    + `</table>`;

  let emailed = false;
  try {
    await sendEmail({
      to: STUDIO_INBOX,
      subject: `[Booking] ${f.name}, ${f.date}`,
      html: bookingEmail(
        `New booking from ${f.name}`,
        `<h1 style="margin:0 0 4px;font-size:24px;line-height:30px;color:#1E2419">New booking</h1>`
        + `<p style="margin:0 0 16px;font-size:14px;line-height:21px;color:#6A6553">From the price page on impactaistudio.com. Reply within 24 hours.</p>`
        + details,
      ),
      type: "CONTACT_FORM",
      metadata: { source: "photo-booking", date: f.date, reach },
    });
    emailed = true;
  } catch (e) {
    console.error("[photo-booking] studio email failed", e instanceof Error ? e.message : e);
  }

  let confirmation = false;
  if (email && rateLimit(`photo-booking-to:${email}`, 3, HOUR).allowed) {
    const first = esc(f.name.split(/\s+/)[0] ?? "");
    const clientDetails =
      `<table cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;font-family:Arial,Helvetica,sans-serif">`
      + row("Date", f.date) + row("Location", f.addr)
      + row("Estimate", f.total + (f.meta ? ` (${f.meta})` : "")) + row("Deposit (30%)", f.deposit)
      + row("Shoot", f.lines) + row("Notes", f.note) + row("We will reach you by", `${reach} at ${f.phone}`)
      + `</table>`;
    try {
      await sendEmail({
        to: email,
        subject: "We got your booking · AIM Studio",
        html: bookingEmail(
          "We got your booking",
          `<p style="margin:0 0 14px">Hi ${first},</p>`
          + `<p style="margin:0 0 18px">Thank you for booking with AIM Studio. We've received your request and <strong>we'll reply within 24 hours</strong> to confirm your date.</p>`
          + clientDetails
          + `<p style="margin:22px 0 14px">Want to hold your date now? Pay the 30% deposit${f.deposit ? ` (${esc(f.deposit)})` : ""}:</p>`
          + `<p style="margin:0 0 18px"><a href="${DEPOSIT_LINK}" style="display:inline-block;background:#1E2419;color:#ffffff;text-decoration:none;font-size:16px;font-weight:bold;padding:13px 24px;border-radius:99px">Pay deposit online</a></p>`
          + `<p style="margin:0;font-size:13px;line-height:20px;color:#6A6553">Other ways to pay: <a href="${SITE}/photo-shoots#pay" style="color:#9A7300">impactaistudio.com/photo-shoots</a>. Questions? Just reply to this email or text 848-466-5005.</p>`,
        ),
        type: "ACCOUNT",
        metadata: { source: "photo-booking-confirmation" },
      });
      confirmation = true;
    } catch (e) {
      console.error("[photo-booking] confirmation email failed", e instanceof Error ? e.message : e);
    }
  }

  return reply({ ok: true, emailed, confirmation });
}
