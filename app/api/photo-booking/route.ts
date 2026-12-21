/**
 * POST /api/photo-booking
 *
 * Public booking request from the photo-shoot price page (/photo-shoots/estimate,
 * a static page served by the aim-studio-front project through Project Routes).
 *   1. Emails the booking to the studio inbox (CONTACT_FORM type).
 *   2. If the client gave an email, sends them a confirmation (we reply within 24 hours).
 *
 * Abuse limits: honeypot field, per-IP / per-phone / per-recipient rate limits,
 * strict field lengths, HTML-escaped output. Nothing is stored in the database.
 * The client also texts or WhatsApps the booking to us from their own phone,
 * so a failed email never loses a booking.
 */

import { NextResponse } from "next/server";
import { sendEmail } from "@/lib/email";
import { premiumTransactionalEmail } from "@/lib/email-base";
import { rateLimit } from "@/lib/rate-limit";
import { getClientIpHash } from "@/lib/request-ip";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const STUDIO_INBOX = "aimstudio@impactaistudio.com";
const DEPOSIT_LINK = "https://square.link/u/028YjM7X";
const HOUR = 60 * 60 * 1000;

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
  return `<tr><td style="padding:6px 14px 6px 0;color:#6b7280;font-size:14px;vertical-align:top;white-space:nowrap">${esc(k)}</td>`
    + `<td style="padding:6px 0;font-size:14px">${esc(v).replace(/\n/g, "<br>")}</td></tr>`;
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
    `<table cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse">`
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
      html: premiumTransactionalEmail({
        label: "Photo shoot booking",
        title: `New booking from ${f.name}`,
        bodyHtml: `<p style="margin:0 0 16px">From the price page on impactaistudio.com. Reply within 24 hours.</p>${details}`,
      }),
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
      `<table cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse">`
      + row("Date", f.date) + row("Location", f.addr)
      + row("Estimate", f.total + (f.meta ? ` (${f.meta})` : "")) + row("Deposit (30%)", f.deposit)
      + row("Shoot", f.lines) + row("Notes", f.note) + row("We will reach you by", `${reach} at ${f.phone}`)
      + `</table>`;
    try {
      await sendEmail({
        to: email,
        subject: "We got your booking · AIM Studio",
        html: premiumTransactionalEmail({
          label: "Booking received",
          title: `Thank you, ${f.name.split(/\s+/)[0] ?? ""}`,
          bodyHtml:
            `<p style="margin:0 0 16px">Hi ${first}, thank you for booking with AIM Studio. We've received your request and <strong>we'll reply within 24 hours</strong> to confirm your date.</p>`
            + clientDetails
            + `<p style="margin:20px 0 12px">Want to hold your date now? Pay the 30% deposit${f.deposit ? ` (${esc(f.deposit)})` : ""}:</p>`
            + `<p style="margin:0 0 20px"><a href="${DEPOSIT_LINK}" style="display:inline-block;background:#ffffff;color:#0b0b0f;text-decoration:none;font-weight:700;padding:12px 22px;border-radius:99px">Pay deposit online</a></p>`
            + `<p style="margin:0;font-size:13px;color:#9ca3af">Other ways to pay: <a href="https://impactaistudio.com/photo-shoots#pay" style="color:#e8c97e">impactaistudio.com/photo-shoots</a>. Questions? Reply to this email or text 848-466-5005.</p>`,
        }),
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
