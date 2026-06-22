import { db } from "@workspace/db";
import { users, referrals } from "@workspace/db";
import { eq, and, sql } from "drizzle-orm";
import { grantCustomerEntitlement, listEntitlements } from "@replit/revenuecat-sdk";
import { logger } from "./logger";
import { getRevenueCatClient } from "./revenueCatClient";

const RC_ENTITLEMENT = "pro";

function getRcProjectId(): string {
  return process.env.REVENUECAT_PROJECT_ID ?? "";
}

export const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;
const ENTITLEMENT_CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour

let cachedProEntitlementId: string | null = null;
let cachedProEntitlementIdAt = 0;

export async function getProEntitlementId(): Promise<string | null> {
  const now = Date.now();
  if (cachedProEntitlementId && now - cachedProEntitlementIdAt < ENTITLEMENT_CACHE_TTL_MS) {
    return cachedProEntitlementId;
  }
  const rcProjectId = getRcProjectId();
  if (!rcProjectId) return null;

  try {
    const client = getRevenueCatClient();
    const { data, error } = await listEntitlements({
      client,
      path: { project_id: rcProjectId },
    });
    if (error || !data?.items) {
      logger.warn({ error }, "Could not list RC entitlements to find pro ID");
      return null;
    }
    const proEnt = data.items.find(
      (e: { lookup_key: string; id: string }) => e.lookup_key === RC_ENTITLEMENT
    );
    if (!proEnt) {
      logger.warn({ RC_ENTITLEMENT }, "Pro entitlement not found in RC project");
      return null;
    }
    cachedProEntitlementId = proEnt.id;
    cachedProEntitlementIdAt = now;
    logger.info({ entitlementId: cachedProEntitlementId }, "Cached pro entitlement ID from RC");
    return cachedProEntitlementId;
  } catch (err) {
    logger.warn({ err }, "Error fetching RC entitlement list");
    return null;
  }
}

/**
 * When a referee completes their first paid purchase, credit the referrer with 1 free month of Pro.
 *
 * Flow (RC is the authority; DB mirrors RC):
 * 1. Atomically claim the referral row (pending → credited) — idempotency guard.
 *    Concurrent INITIAL_PURCHASE retries will update 0 rows and return early.
 * 2. Fresh-read the referrer's current subscription expiry POST-transaction so we
 *    compute a current (not stale) base for the RC grant call.
 * 3. Call RC's grantCustomerEntitlement API. If it fails, revert the referral back
 *    to "pending" so the next webhook re-delivery can retry.
 * 4. Only after RC confirms success: update the referrer's subscription row in DB
 *    using an atomic SQL GREATEST expression so concurrent credits from different
 *    referrals stack correctly under Postgres row-level locking.
 */
export async function creditReferrerIfApplicable(
  refereeDbId: number,
  refereeClerkId: string
): Promise<void> {
  try {
    const pendingReferral = await db.query.referrals.findFirst({
      where: and(eq(referrals.refereeId, refereeDbId), eq(referrals.status, "pending")),
    });
    if (!pendingReferral) return;

    const referrer = await db.query.users.findFirst({
      where: eq(users.id, pendingReferral.referrerId),
    });
    if (!referrer) {
      logger.warn({ referralId: pendingReferral.id }, "Referral referrer not found — skipping credit");
      return;
    }

    // Step 1: Atomically claim the referral row (idempotency guard only — no user update yet).
    let claimed = false;
    await db.transaction(async (tx) => {
      const claimRows = await tx
        .update(referrals)
        .set({ status: "credited", creditedAt: new Date() })
        .where(and(eq(referrals.id, pendingReferral.id), eq(referrals.status, "pending")))
        .returning({ id: referrals.id });

      if (claimRows.length === 0) return;
      claimed = true;
    });

    if (!claimed) {
      logger.info(
        { referralId: pendingReferral.id },
        "Referral already credited by concurrent request — skipping"
      );
      return;
    }

    // Step 2: Fresh-read referrer subscription post-transaction to minimise staleness
    // when computing the expiry to send to RC.
    const freshReferrer = await db.query.users.findFirst({
      where: eq(users.id, referrer.id),
      columns: { subscriptionExpiresAt: true },
    });
    const baseMs =
      freshReferrer?.subscriptionExpiresAt && freshReferrer.subscriptionExpiresAt > new Date()
        ? freshReferrer.subscriptionExpiresAt.getTime()
        : Date.now();
    const newExpiry = new Date(baseMs + THIRTY_DAYS_MS);

    // Step 3: Grant via RC (RC is the authority). If RC fails, revert the referral to
    // "pending" so the next webhook delivery retries instead of silently dropping it.
    let rcGranted = false;
    try {
      const proEntitlementId = await getProEntitlementId();
      if (proEntitlementId) {
        const client = getRevenueCatClient();
        const { error: grantError } = await grantCustomerEntitlement({
          client,
          path: { project_id: getRcProjectId(), customer_id: referrer.clerkUserId },
          body: { entitlement_id: proEntitlementId, expires_at: newExpiry.getTime() },
        });
        if (grantError) {
          logger.warn({ grantError, referrerId: referrer.id }, "RC grant returned error");
        } else {
          rcGranted = true;
          logger.info({ referrerId: referrer.id, newExpiry }, "RC entitlement granted");
        }
      } else {
        logger.warn(
          { referrerId: referrer.id },
          "Pro entitlement ID unavailable — cannot grant via RC"
        );
      }
    } catch (rcErr) {
      logger.warn({ rcErr, referrerId: referrer.id }, "RC grant threw unexpectedly");
    }

    if (!rcGranted) {
      // Revert referral to pending so RC SDK delivery retries can re-attempt
      try {
        await db
          .update(referrals)
          .set({ status: "pending", creditedAt: null })
          .where(eq(referrals.id, pendingReferral.id));
        logger.info(
          { referralId: pendingReferral.id },
          "Referral reverted to pending after RC failure — will retry on next delivery"
        );
      } catch (revertErr) {
        logger.error(
          { revertErr, referralId: pendingReferral.id },
          "CRITICAL: RC failed AND revert failed — referral may be stuck credited without RC grant"
        );
      }
      return;
    }

    // Step 4: RC confirmed — mirror to DB. SQL GREATEST expression ensures two concurrent
    // credits for the same referrer (from two different referrals) stack correctly because
    // Postgres serialises updates to the same row under row-level locking.
    await db
      .update(users)
      .set({
        subscriptionStatus: "pro",
        subscriptionExpiresAt: sql`GREATEST(COALESCE(subscription_expires_at, NOW()), NOW()) + interval '30 days'`,
        updatedAt: new Date(),
      })
      .where(eq(users.id, referrer.id));

    logger.info(
      {
        referralId: pendingReferral.id,
        referrerId: referrer.id,
        referrerClerkId: referrer.clerkUserId,
        refereeClerkId,
        newExpiry,
      },
      "Referral fully credited — referrer granted 1 free month of Pro"
    );
  } catch (err) {
    logger.error({ err, refereeDbId }, "creditReferrerIfApplicable failed — webhook still acks");
  }
}
