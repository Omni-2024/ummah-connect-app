import Request from "@/lib/http";
import { isAxiosError } from "axios";
import { Meta } from "@/lib/endpoints/serviceFns";

export enum ScopeType { ALL = "all", LAST_WEEK = "last_week", LAST_30D = "last_30d", MONTH = "month", RANGE = "range" }
export enum GroupByType { NONE = "none", DAY = "day", WEEK = "week", MONTH = "month" }
export interface GetStatsParams { scope?: ScopeType; groupBy?: GroupByType; month?: number; year?: number; start?: string; end?: string; providerId?: string | null; topLimit?: number }
export type ProviderTransferStatus = "pending" | "pending_payout" | "payout_processing" | "transferred" | "paid" | "payout_failed";
export type RefundStatus = "none" | "processing" | "partially_refunded" | "refunded" | "failed";
export interface Payment {
  id: string; userId: string; serviceId: string; serviceName: string;
  status: "failed" | "pending" | "succeeded" | "refunded" | string;
  // Legacy clients may reference these. Scoped endpoint intentionally redacts them.
  receiptUrl?: string; last4?: string; paymentMethod?: string; paymentIntent?: string; chargeId?: string;
  amount?: number; amount_gross?: number; provider_amount?: number; platform_fee_amount?: number;
  currency?: string; payoutCurrency?: string; actualPayoutAmount?: number;
  stripeTransferId?: string; stripePayoutIntentId?: string; payoutBatchId?: string;
  createdAt: string; updatedAt: string; customerPaidAt?: string | null;
  providerTransferStatus: ProviderTransferStatus; providerTransferredAt?: string | null;
  paidToProviderDate?: string | null; paidToProvider?: boolean; payoutType?: "connect" | "global_payouts";
  payoutEligibleAt?: string | null; payoutInitiatedAt?: string | null; payoutObservedAt?: string | null;
  refundEligibleUntil?: string | null; refundedAt?: string | null; refundedAmount: number; pendingRefundAmount: number;
  refundStatus: RefundStatus; reviewRequired?: boolean;
  refundEligibility: { eligible: boolean; requiresReview: boolean; reason: string; remaining: number };
}
export interface StatsFilters { scope: ScopeType; start: string; end: string; groupBy: GroupByType }
export interface StatsTotals { revenue: number; paymentsCount: number; registeredUsers: number; registeredProviders: number }
export interface StatsGrowth { usersPct: number; providersPct: number; paymentsPct: number; revenuePct: number }
export interface TopService { serviceId: string; orders: number; revenue: number }
export interface TopProvider { providerId: string; providerName: string | null; orders: number; revenue: number }
export interface StatsPoint { period: string; revenue: number; paymentsCount: number }
export interface GetStatsData { filters: StatsFilters; totals: StatsTotals; growth: StatsGrowth; topServices: TopService[]; topProviders: TopProvider[]; series?: StatsPoint[] }
export interface GetStatsFnRes { data: GetStatsData }
export interface GetAllPaymentsFnRes { data: Payment[]; meta: Meta }
const EMPTY_STATS: GetStatsFnRes = {
  data: { filters: { scope: ScopeType.LAST_30D, start: new Date(Date.now()-30*86400000).toISOString(), end: new Date().toISOString(), groupBy: GroupByType.DAY }, totals: { revenue: 0, paymentsCount: 0, registeredUsers: 0, registeredProviders: 0 }, growth: { usersPct: 0, providersPct: 0, paymentsPct: 0, revenuePct: 0 }, topServices: [], topProviders: [], series: [] }
};
export const getStatsFn = async (params: GetStatsParams) => {
  try { return (await Request<GetStatsFnRes>({ method: "get", url: "/api/payment/stats/summary", params })).data; }
  catch (error) { if (isAxiosError(error) && error.response?.status === 404) return EMPTY_STATS; throw error; }
};
interface GetAllPaymentFns { limit: number; offset: number; providerId?: string }
export const getPayments = async (params: GetAllPaymentFns) =>
    (await Request<GetAllPaymentsFnRes>({ method: "get", url: "/api/payment", params })).data;
export const getPaymentsByUserIdFn = async (userId: string, limit: number, offset: number) =>
    (await Request<GetAllPaymentsFnRes>({ method: "get", url: "/api/payment/user", params: { userId, limit, offset } })).data;
export const getPaymentsByServiceFn = async (id: string, limit = 100, offset = 0) =>
    (await Request<GetAllPaymentsFnRes>({ method: "get", url: `/api/payment/service/${id}`, params: { limit, offset } })).data;
export const getPaymentByIdFn = async (userId: string, serviceId: string) =>
    (await Request<Payment>({ method: "get", url: "/api/payment/single/payment", params: { userId, serviceId } })).data;
