import { db } from "@workspace/db";
import { usageTracking } from "@workspace/db";
import { eq } from "drizzle-orm";

export const FREE_PLAN_LIMIT = 3;

export async function getOrCreateUsageRecord(
  userId: number | null,
  guestSessionId: string | null
) {
  if (userId !== null) {
    const existing = await db.query.usageTracking.findFirst({
      where: eq(usageTracking.userId, userId),
    });
    if (existing) return existing;
    const [created] = await db
      .insert(usageTracking)
      .values({ userId, planCount: 0 })
      .returning();
    return created;
  }
  if (guestSessionId) {
    const existing = await db.query.usageTracking.findFirst({
      where: eq(usageTracking.guestSessionId, guestSessionId),
    });
    if (existing) return existing;
    const [created] = await db
      .insert(usageTracking)
      .values({ guestSessionId, planCount: 0 })
      .returning();
    return created;
  }
  return null;
}
