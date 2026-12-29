import { z } from "zod";
import { and, desc, eq, gt, sql } from "drizzle-orm";
import { ORPCError } from "@orpc/server";
import { Webhook } from "standardwebhooks";
import type { Context } from "hono";
import { db } from "../database";
import { payments, webhooks } from "../database/schema";
import { authed } from "../middleware/auth";
import { plans, products } from "../../shared/catalog";
import { problem, workspace } from "./workspace";
const catalog = [...plans.slice(1), ...products];
const month = 30 * 86400000;
export function billingMode() {
  return process.env.YOCO_SECRET_KEY?.startsWith("sk_test_") ? "test" : "live";
}
const ready = () =>
  !!process.env.YOCO_WEBHOOK_SECRET &&
  !!process.env.WEBSITE_URL &&
  (billingMode() === "test" ||
    (process.env.YOCO_SECRET_KEY?.startsWith("sk_live_") &&
      process.env.YOCO_ENABLE_LIVE === "true"));
export async function entitlement(id: string) {
  const rows = await db
    .select({ product: payments.product, expiresAt: payments.expiresAt })
    .from(payments)
    .where(
      and(
        eq(payments.businessId, id),
        eq(payments.status, "paid"),
        eq(payments.mode, billingMode()),
      ),
    );
  const plan =
    [...plans]
      .reverse()
      .find((p) =>
        rows.some((r) => r.product === p.id && r.expiresAt && r.expiresAt > Date.now()),
      ) ?? plans[0];
  const expiry = rows
    .filter((r) => r.product === plan.id)
    .reduce((a, r) => Math.max(a, r.expiresAt ?? 0), 0);
  return {
    plan: plan.id,
    expiry,
    credits: plan.credits,
    boost: rows.filter((r) => r.product === "credits").length * 25,
    downloads: rows
      .filter((r) => ["templates", "playbook"].includes(r.product))
      .map((r) => r.product),
  };
}
const checkoutResponse = z.object({ id: z.string().min(1), redirectUrl: z.url() });
async function yoco(path: string, options?: RequestInit) {
  return fetch("https://payments.yoco.com/api" + path, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${process.env.YOCO_SECRET_KEY}`,
      ...options?.headers,
    },
    signal: AbortSignal.timeout(12000),
  });
}
export const billing = {
  get: authed.handler(async ({ context }) => {
    const b = await workspace(context.user.id);
    return {
      entitlement: await entitlement(b.id),
      available: !!ready(),
      mode: billingMode(),
      history: await db
        .select({
          id: payments.id,
          product: payments.product,
          status: payments.status,
          amount: payments.amount,
          created: payments.created,
          mode: payments.mode,
          refunded: payments.refunded,
        })
        .from(payments)
        .where(eq(payments.businessId, b.id))
        .orderBy(desc(payments.created))
        .limit(100),
    };
  }),
  checkout: authed
    .input(z.object({ product: z.string().max(30), attempt: z.uuid() }))
    .handler(async ({ input, context }) => {
      if (!ready())
        throw new ORPCError("SERVICE_UNAVAILABLE", {
          message: "Yoco checkout is not enabled. No payment has been taken.",
        });
      const b = await workspace(context.user.id),
        item = catalog.find((x) => x.id === input.product);
      if (!item) throw problem("Unknown product.");
      const mode = billingMode(),
        id = input.attempt;
      const scope = and(
        eq(payments.id, id),
        eq(payments.businessId, b.id),
        eq(payments.product, item.id),
        eq(payments.mode, mode),
      );
      const recent = await db
        .select({ n: sql<number>`count(*)` })
        .from(payments)
        .where(and(eq(payments.businessId, b.id), gt(payments.created, Date.now() - 600000)));
      if (Number(recent[0]?.n) >= 12)
        throw new ORPCError("TOO_MANY_REQUESTS", {
          message: "Wait a few minutes before trying again.",
        });
      const inserted = await db
        .insert(payments)
        .values({ id, businessId: b.id, product: item.id, amount: item.price, mode })
        .onConflictDoNothing()
        .returning({ id: payments.id });
      if (!inserted.length) {
        const [old] = await db.select().from(payments).where(scope);
        if (old?.status === "pending" && old.checkoutUrl) return { url: old.checkoutUrl };
        throw new ORPCError("CONFLICT", {
          message: "This checkout attempt has already been used. Start a new one.",
        });
      }
      try {
        const location = new URL("/workspace/billing", process.env.WEBSITE_URL).toString();
        const response = await yoco("/checkouts", {
          method: "POST",
          headers: { "Idempotency-Key": id },
          body: JSON.stringify({
            amount: item.price,
            currency: "ZAR",
            successUrl: location + "?checkout=returned",
            cancelUrl: location + "?checkout=cancelled",
            failureUrl: location + "?checkout=failed",
            metadata: { transactionId: id },
          }),
        });
        if (!response.ok) throw Error(`Checkout provider status ${response.status}`);
        const data = checkoutResponse.parse(await response.json());
        const url = new URL(data.redirectUrl);
        if (
          url.protocol !== "https:" ||
          !(url.hostname === "yoco.com" || url.hostname.endsWith(".yoco.com"))
        )
          throw Error("Unrecognised provider URL");
        await db
          .update(payments)
          .set({ checkoutId: data.id, checkoutUrl: data.redirectUrl, status: "pending" })
          .where(scope);
        return { url: data.redirectUrl };
      } catch (error) {
        console.warn(
          "Yoco checkout creation failed",
          id,
          error instanceof Error ? error.message : "unknown",
        );
        await db.update(payments).set({ status: "checkout_error" }).where(scope);
        throw new ORPCError("BAD_GATEWAY", {
          message: "Yoco could not start checkout. No purchase was unlocked.",
        });
      }
    }),
  reconcile: authed.input(z.object({ id: z.uuid() })).handler(async ({ input, context }) => {
    const b = await workspace(context.user.id);
    const [p] = await db
      .select()
      .from(payments)
      .where(and(eq(payments.businessId, b.id), eq(payments.id, input.id)));
    if (!p) throw new ORPCError("NOT_FOUND");
    if (!p.checkoutId || !ready() || p.mode !== billingMode())
      return { recorded: p.status, provider: "Unavailable" };
    const res = await yoco("/checkouts/" + encodeURIComponent(p.checkoutId));
    if (!res.ok)
      throw new ORPCError("BAD_GATEWAY", { message: "Yoco status is temporarily unavailable." });
    const data = z.object({ status: z.string().max(40) }).parse(await res.json());
    return { recorded: p.status, provider: data.status };
  }),
  download: authed
    .input(z.object({ product: z.enum(["templates", "playbook"]) }))
    .handler(async ({ input, context }) => {
      const b = await workspace(context.user.id);
      if (!(await entitlement(b.id)).downloads.includes(input.product))
        throw new ORPCError("FORBIDDEN");
      return input.product === "templates"
        ? "CLIENT RETENTION TEMPLATES\n\nBooking reminder: Hi [name], your [service] with [business] is booked for [date] at [time]. Reply if you need to reschedule.\n\nAftercare: Hi [name], thanks for choosing [business]. Here is one tip to get the most out of [service]: [tip].\n\nWin-back (opt-in only): Hi [name], it has been a while since your last [service]. We have space on [days]. Would you like a time? Reply STOP if you no longer want updates.\n\nReferral request: If you know someone who needs [service], send them [booking link]. Thanks for supporting our small business."
        : "30-DAY GROWTH PLAYBOOK\n\nWeek 1: Log every sale and expense. Rank services by cash margin. Pick one profitable service to promote.\n\nWeek 2: Follow up on open quotes. Add a booking link to your public profile. Track customer source at booking.\n\nWeek 3: Ask satisfied clients for permission to send reminders. Write one opt-in win-back message. Record replies and bookings.\n\nWeek 4: Compare your margin and bookings to Week 1. Keep the activity that created paid work and stop what did not. Set a new weekly target.";
    }),
};
const eventSchema = z.object({
  type: z.string(),
  payload: z
    .object({
      id: z.string(),
      mode: z.enum(["test", "live"]),
      status: z.string(),
      amount: z.number().int().positive(),
      currency: z.string(),
      metadata: z.object({
        checkoutId: z.string().optional(),
        transactionId: z.uuid().optional(),
      }).passthrough(),
    })
    .passthrough(),
});
export async function yocoWebhook(c: Context) {
  const secret = process.env.YOCO_WEBHOOK_SECRET;
  if (!secret || !ready()) return c.json({ error: "Webhook disabled" }, 503);
  const id = c.req.header("webhook-id"),
    signature = c.req.header("webhook-signature"),
    timestamp = c.req.header("webhook-timestamp");
  if (!id || !signature || !timestamp) return c.json({ error: "Unsigned request" }, 400);
  if (!/^\d{1,12}$/.test(timestamp) || Math.abs(Date.now() / 1000 - Number(timestamp)) > 180) return c.json({error:"Invalid timestamp"},400);
  if (Number(c.req.header("content-length") ?? 0) > 65536)
    return c.json({ error: "Too large" }, 413);
  const body = await c.req.text();
  if (body.length > 65536) return c.json({ error: "Too large" }, 413);
  let data: unknown;
  try {
    data = new Webhook(secret).verify(body, {
      "webhook-id": id,
      "webhook-timestamp": timestamp,
      "webhook-signature": signature,
    });
  } catch {
    return c.json({ error: "Invalid signature" }, 400);
  }
  const parsed = eventSchema.safeParse(data);
  if (
    !parsed.success ||
    !["payment.succeeded", "payment.failed", "refund.succeeded"].includes(parsed.data.type)
  )
    return c.json({ received: true, ignored: true }, 200);
  const { type, payload: p } = parsed.data;
  // Checkout creation stores our local payment attempt in metadata.transactionId.
  // Some Yoco payloads also include metadata.checkoutId; support both references.
  if (!p.metadata.transactionId && !p.metadata.checkoutId)
    return c.json({ received: true, ignored: true }, 200);
  await db.transaction(async (tx) => {
    const logged = await tx
      .insert(webhooks)
      .values({ id, type, outcome: "ignored" })
      .onConflictDoNothing()
      .returning({ id: webhooks.id });
    if (!logged.length) return;
    const [payment] = await tx
      .select()
      .from(payments)
      .where(
        p.metadata.transactionId
          ? eq(payments.id, p.metadata.transactionId)
          : eq(payments.checkoutId, p.metadata.checkoutId!),
      );
    if (!payment || payment.currency !== p.currency || payment.mode !== p.mode) return;
    const log = (outcome: string) =>
      tx.update(webhooks).set({ transactionId: payment.id, outcome }).where(eq(webhooks.id, id));
    if (
      type === "payment.succeeded" &&
      p.status === "succeeded" &&
      p.amount === payment.amount &&
      ["pending", "failed"].includes(payment.status)
    ) {
      const [old] = await tx
        .select({ expiry: sql<number | null>`max(${payments.expiresAt})` })
        .from(payments)
        .where(
          and(
            eq(payments.businessId, payment.businessId),
            eq(payments.mode, payment.mode),
            eq(payments.product, payment.product),
            eq(payments.status, "paid"),
          ),
        );
      const now = Date.now(),
        expiresAt = plans.some((plan) => plan.id === payment.product)
          ? Math.max(now, old?.expiry ?? 0) + month
          : null;
      await tx
        .update(payments)
        .set({ status: "paid", paymentId: p.id, paidAt: now, expiresAt })
        .where(eq(payments.id, payment.id));
      await log("paid");
    } else if (type === "payment.failed" && payment.status === "pending") {
      await tx.update(payments).set({ status: "failed" }).where(eq(payments.id, payment.id));
      await log("failed");
    } else if (
      type === "refund.succeeded" &&
      p.status === "succeeded" &&
      payment.status === "paid"
    ) {
      const existing = await tx
        .select({ id: webhooks.id })
        .from(webhooks)
        .where(eq(webhooks.id, "refund:" + p.id));
      if (existing.length) return;
      await tx
        .insert(webhooks)
        .values({ id: "refund:" + p.id, type, transactionId: payment.id, outcome: "refund-id" });
      const refunded = Math.min(payment.amount, payment.refunded + p.amount);
      await tx
        .update(payments)
        .set({ refunded, ...(refunded === payment.amount ? { status: "refunded" } : {}) })
        .where(eq(payments.id, payment.id));
      await log("refund");
    }
  });
  return c.json({ received: true }, 200);
}
