import { Router, type IRouter, type Request, type Response, type NextFunction } from "express";
import { db } from "@workspace/db";
import { users } from "@workspace/db";
import { eq } from "drizzle-orm";
import { logger } from "../lib/logger";
import { creditReferrerIfApplicable } from "../lib/referralCredit";

const router: IRouter = Router();

const WEBHOOK_SECRET = process.env.REVENUECAT_WEBHOOK_SECRET;

type RevenueCatEventType =
  | "INITIAL_PURCHASE"
  | "RENEWAL"
  | "CANCELLATION"
  | "UNCANCELLATION"
  | "EXPIRATION"
  | "BILLING_ISSUE"
  | "PRODUCT_CHANGE"
  | "SUBSCRIBER_ALIAS"
  | "TEST";

interface RevenueCatEvent {
  type: RevenueCatEventType;
  app_user_id: string;
  aliases?: string[];
  expiration_at_ms?: number | null;
  product_id?: string;
  period_type?: "TRIAL" | "INTRO" | "NORMAL" | "PROMOTIONAL";
  is_trial_conversion?: boolean;
}

interface RevenueCatWebhookPayload {
  event: RevenueCatEvent;
  api_version: string;
}

router.post(
  "/webhooks/revenuecat",
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      // Auth check — fail-closed: require secret in production, warn in development
      if (!WEBHOOK_SECRET) {
        if (process.env.NODE_ENV !== "development") {
          logger.error("REVENUECAT_WEBHOOK_SECRET is not set — rejecting webhook (fail-closed)");
          res.status(503).json({ error: "Webhook not configured" });
          return;
        }
        logger.warn("REVENUECAT_WEBHOOK_SECRET not set — skipping auth check (development only)");
      } else {
        const authHeader = req.headers.authorization ?? "";
        const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : authHeader;
        if (token !== WEBHOOK_SECRET) {
          res.status(401).json({ error: "Unauthorized" });
          return;
        }
      }

      const payload = req.body as RevenueCatWebhookPayload;
      if (!payload?.event?.type || !payload?.event?.app_user_id) {
        res.status(400).json({ error: "Invalid payload" });
        return;
      }

      const { event } = payload;
      const clerkUserId = event.app_user_id;

      logger.info({ eventType: event.type, clerkUserId }, "RevenueCat webhook received");

      // Resolve user by app_user_id first, then fall back to known aliases
      let user = await db.query.users.findFirst({
        where: eq(users.clerkUserId, clerkUserId),
      });

      if (!user && event.aliases && event.aliases.length > 0) {
        for (const alias of event.aliases) {
          user = await db.query.users.findFirst({
            where: eq(users.clerkUserId, alias),
          });
          if (user) {
            logger.info({ clerkUserId, alias, userId: user.id }, "Resolved user via alias");
            break;
          }
        }
      }

      if (!user) {
        logger.warn({ clerkUserId }, "RevenueCat webhook: user not found (including aliases)");
        res.status(200).json({ received: true });
        return;
      }

      const expiresAt = event.expiration_at_ms ? new Date(event.expiration_at_ms) : null;

      switch (event.type) {
        case "INITIAL_PURCHASE":
        case "RENEWAL":
        case "UNCANCELLATION":
          await db
            .update(users)
            .set({
              subscriptionStatus: "pro",
              subscriptionExpiresAt: expiresAt,
              revenuecatUserId: clerkUserId,
              updatedAt: new Date(),
            })
            .where(eq(users.id, user.id));
          logger.info({ clerkUserId, eventType: event.type }, "User upgraded to Pro");

          // Credit referrer only on confirmed first paid conversion:
          // - INITIAL_PURCHASE where period_type is not TRIAL (or unset = legacy/paid)
          // - RENEWAL that is a trial-to-paid conversion (is_trial_conversion = true)
          {
            const isFirstPaidConversion =
              (event.type === "INITIAL_PURCHASE" && event.period_type !== "TRIAL") ||
              (event.type === "RENEWAL" && event.is_trial_conversion === true);
            if (isFirstPaidConversion) {
              await creditReferrerIfApplicable(user.id, clerkUserId);
            }
          }
          break;

        case "CANCELLATION":
          await db
            .update(users)
            .set({ subscriptionExpiresAt: expiresAt, updatedAt: new Date() })
            .where(eq(users.id, user.id));
          logger.info({ clerkUserId }, "Subscription cancelled — keeping Pro until expiry");
          break;

        case "EXPIRATION":
        case "BILLING_ISSUE":
          await db
            .update(users)
            .set({ subscriptionStatus: "free", subscriptionExpiresAt: null, updatedAt: new Date() })
            .where(eq(users.id, user.id));
          logger.info({ clerkUserId, eventType: event.type }, "User downgraded to Free");
          break;

        default:
          logger.info({ eventType: event.type }, "RevenueCat webhook: unhandled event type");
      }

      res.status(200).json({ received: true });
    } catch (err) {
      next(err);
    }
  }
);

export default router;
