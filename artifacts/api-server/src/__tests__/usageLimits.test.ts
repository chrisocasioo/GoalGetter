import { describe, it, expect, vi, beforeEach } from "vitest";

const { mockFindFirst, mockReturning, mockValues, mockInsert } = vi.hoisted(() => {
  const mockReturning = vi.fn();
  const mockValues = vi.fn(() => ({ returning: mockReturning }));
  const mockInsert = vi.fn(() => ({ values: mockValues }));
  const mockFindFirst = vi.fn();
  return { mockFindFirst, mockReturning, mockValues, mockInsert };
});

// Mock drizzle-orm so eq/and don't throw with mock schema objects
vi.mock("drizzle-orm", () => ({
  eq: vi.fn((_a: unknown, _b: unknown) => ({ _tag: "eq", _a, _b })),
  and: vi.fn((...args: unknown[]) => ({ _tag: "and", args })),
}));

vi.mock("@workspace/db", () => ({
  db: {
    query: {
      usageTracking: { findFirst: mockFindFirst },
    },
    insert: mockInsert,
  },
  usageTracking: {
    userId: "MOCK_USER_ID_COL",
    guestSessionId: "MOCK_GUEST_SESSION_ID_COL",
    id: "MOCK_ID_COL",
  },
}));

import { getOrCreateUsageRecord, FREE_PLAN_LIMIT } from "../lib/usageLimits";

describe("FREE_PLAN_LIMIT", () => {
  it("is 3", () => {
    expect(FREE_PLAN_LIMIT).toBe(3);
  });
});

describe("getOrCreateUsageRecord", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockValues.mockReturnValue({ returning: mockReturning });
    mockInsert.mockReturnValue({ values: mockValues });
  });

  it("returns existing record when one exists for userId", async () => {
    const record = { id: 1, userId: 42, planCount: 2 };
    mockFindFirst.mockResolvedValue(record);

    const result = await getOrCreateUsageRecord(42, null);

    expect(result).toBe(record);
    expect(mockInsert).not.toHaveBeenCalled();
  });

  it("creates and returns new record when none exists for userId", async () => {
    const newRecord = { id: 2, userId: 42, planCount: 0 };
    mockFindFirst.mockResolvedValue(undefined);
    mockReturning.mockResolvedValue([newRecord]);

    const result = await getOrCreateUsageRecord(42, null);

    expect(mockInsert).toHaveBeenCalled();
    expect(result).toEqual(newRecord);
  });

  it("returns existing record when one exists for guestSessionId", async () => {
    const record = { id: 3, guestSessionId: "abc123", planCount: 1 };
    mockFindFirst.mockResolvedValue(record);

    const result = await getOrCreateUsageRecord(null, "abc123");

    expect(result).toBe(record);
    expect(mockInsert).not.toHaveBeenCalled();
  });

  it("creates and returns new record when none exists for guestSessionId", async () => {
    const newRecord = { id: 4, guestSessionId: "abc123", planCount: 0 };
    mockFindFirst.mockResolvedValue(undefined);
    mockReturning.mockResolvedValue([newRecord]);

    const result = await getOrCreateUsageRecord(null, "abc123");

    expect(mockInsert).toHaveBeenCalled();
    expect(result).toEqual(newRecord);
  });

  it("returns null and skips DB when both userId and guestSessionId are null", async () => {
    const result = await getOrCreateUsageRecord(null, null);

    expect(result).toBeNull();
    expect(mockFindFirst).not.toHaveBeenCalled();
    expect(mockInsert).not.toHaveBeenCalled();
  });

  it("uses the userId path and ignores guestSessionId when userId is provided", async () => {
    const record = { id: 5, userId: 99, planCount: 0 };
    mockFindFirst.mockResolvedValue(record);

    const result = await getOrCreateUsageRecord(99, "some-guest-id");

    expect(result).toBe(record);
    // Only called once — for the userId path, not the guestSessionId path
    expect(mockFindFirst).toHaveBeenCalledTimes(1);
  });
});
