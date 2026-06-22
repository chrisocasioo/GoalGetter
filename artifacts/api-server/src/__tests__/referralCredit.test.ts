import { describe, it, expect, vi, beforeEach } from "vitest";

const {
  mockReferralFindFirst,
  mockUserFindFirst,
  mockTransaction,
  mockUpdate,
  mockGrantCustomerEntitlement,
  mockListEntitlements,
  mockLogger,
} = vi.hoisted(() => ({
  mockReferralFindFirst: vi.fn(),
  mockUserFindFirst: vi.fn(),
  mockTransaction: vi.fn(),
  mockUpdate: vi.fn(),
  mockGrantCustomerEntitlement: vi.fn(),
  mockListEntitlements: vi.fn(),
  mockLogger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

// Mock drizzle-orm to avoid real SQL expression building with mock schema objects
vi.mock("drizzle-orm", () => ({
  eq: vi.fn(() => ({ _tag: "eq" })),
  and: vi.fn(() => ({ _tag: "and" })),
  sql: Object.assign((..._args: unknown[]) => ({ _tag: "sql" }), {
    raw: (..._args: unknown[]) => ({ _tag: "sql_raw" }),
  }),
}));

vi.mock("@workspace/db", () => ({
  db: {
    query: {
      referrals: { findFirst: mockReferralFindFirst },
      users: { findFirst: mockUserFindFirst },
    },
    transaction: mockTransaction,
    update: mockUpdate,
  },
  users: { id: "users_id_col", clerkUserId: "users_clerk_id_col" },
  referrals: {
    id: "referrals_id_col",
    refereeId: "referrals_referee_id_col",
    referrerId: "referrals_referrer_id_col",
    status: "referrals_status_col",
  },
}));

vi.mock("../lib/logger", () => ({
  logger: mockLogger,
}));

vi.mock("../lib/revenueCatClient", () => ({
  getRevenueCatClient: vi.fn(() => ({})),
}));

vi.mock("@replit/revenuecat-sdk", () => ({
  grantCustomerEntitlement: mockGrantCustomerEntitlement,
  listEntitlements: mockListEntitlements,
}));

import { creditReferrerIfApplicable } from "../lib/referralCredit";

function makeUpdateChain(returningRows: unknown[] = []) {
  const returning = vi.fn().mockResolvedValue(returningRows);
  const where = vi.fn(() => ({ returning }));
  const set = vi.fn(() => ({ where }));
  return { set, where, returning };
}

describe("creditReferrerIfApplicable", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.REVENUECAT_PROJECT_ID = "";
  });

  it("returns early without any DB writes when no pending referral exists", async () => {
    mockReferralFindFirst.mockResolvedValue(undefined);

    await creditReferrerIfApplicable(1, "clerk_referee");

    expect(mockTransaction).not.toHaveBeenCalled();
    expect(mockUpdate).not.toHaveBeenCalled();
    expect(mockGrantCustomerEntitlement).not.toHaveBeenCalled();
  });

  it("warns and returns when the referrer user record is not found", async () => {
    mockReferralFindFirst.mockResolvedValue({ id: 10, referrerId: 99, status: "pending" });
    mockUserFindFirst.mockResolvedValue(undefined);

    await creditReferrerIfApplicable(1, "clerk_referee");

    expect(mockLogger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ referralId: 10 }),
      expect.stringContaining("Referral referrer not found")
    );
    expect(mockTransaction).not.toHaveBeenCalled();
    expect(mockGrantCustomerEntitlement).not.toHaveBeenCalled();
  });

  it("skips when transaction claims 0 rows (idempotency: already credited by concurrent request)", async () => {
    mockReferralFindFirst.mockResolvedValue({ id: 10, referrerId: 5, status: "pending" });
    mockUserFindFirst.mockResolvedValue({ id: 5, clerkUserId: "clerk_referrer" });

    mockTransaction.mockImplementation(async (fn: (tx: unknown) => Promise<void>) => {
      const txChain = makeUpdateChain([]); // 0 rows → not claimed
      await fn({ update: vi.fn(() => txChain) });
    });

    await creditReferrerIfApplicable(1, "clerk_referee");

    expect(mockLogger.info).toHaveBeenCalledWith(
      expect.objectContaining({ referralId: 10 }),
      expect.stringContaining("already credited")
    );
    expect(mockGrantCustomerEntitlement).not.toHaveBeenCalled();
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it("reverts referral to pending when the RC entitlement ID is unavailable", async () => {
    mockReferralFindFirst.mockResolvedValue({ id: 10, referrerId: 5, status: "pending" });
    mockUserFindFirst
      .mockResolvedValueOnce({ id: 5, clerkUserId: "clerk_referrer" })
      .mockResolvedValueOnce({ subscriptionExpiresAt: null });

    mockTransaction.mockImplementation(async (fn: (tx: unknown) => Promise<void>) => {
      const txChain = makeUpdateChain([{ id: 10 }]); // 1 row → claimed
      await fn({ update: vi.fn(() => txChain) });
    });

    // No RC_PROJECT_ID → getProEntitlementId returns null → rcGranted stays false
    process.env.REVENUECAT_PROJECT_ID = "";
    mockUpdate.mockReturnValue(makeUpdateChain([]));

    await creditReferrerIfApplicable(1, "clerk_referee");

    expect(mockUpdate).toHaveBeenCalled();
    expect(mockLogger.info).toHaveBeenCalledWith(
      expect.objectContaining({ referralId: 10 }),
      expect.stringContaining("reverted to pending")
    );
    expect(mockGrantCustomerEntitlement).not.toHaveBeenCalled();
  });

  it("grants RC entitlement and updates the referrer in DB when RC succeeds", async () => {
    mockReferralFindFirst.mockResolvedValue({ id: 10, referrerId: 5, status: "pending" });
    mockUserFindFirst
      .mockResolvedValueOnce({ id: 5, clerkUserId: "clerk_referrer" })
      .mockResolvedValueOnce({ subscriptionExpiresAt: null });

    mockTransaction.mockImplementation(async (fn: (tx: unknown) => Promise<void>) => {
      const txChain = makeUpdateChain([{ id: 10 }]); // 1 row → claimed
      await fn({ update: vi.fn(() => txChain) });
    });

    process.env.REVENUECAT_PROJECT_ID = "proj_test";

    mockListEntitlements.mockResolvedValue({
      data: { items: [{ lookup_key: "pro", id: "ent_pro_123" }] },
      error: null,
    });
    mockGrantCustomerEntitlement.mockResolvedValue({ data: {}, error: null });
    mockUpdate.mockReturnValue(makeUpdateChain([]));

    await creditReferrerIfApplicable(1, "clerk_referee");

    expect(mockGrantCustomerEntitlement).toHaveBeenCalledWith(
      expect.objectContaining({
        body: expect.objectContaining({ entitlement_id: "ent_pro_123" }),
      })
    );
    expect(mockUpdate).toHaveBeenCalled();
    expect(mockLogger.info).toHaveBeenCalledWith(
      expect.objectContaining({ referralId: 10 }),
      expect.stringContaining("Referral fully credited")
    );
  });
});
