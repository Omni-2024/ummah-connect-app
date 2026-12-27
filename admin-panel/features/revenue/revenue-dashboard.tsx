"use client";
import { useEffect, useId, useRef, useState } from "react";
import { Calendar, ChevronDown, Check, RefreshCw } from "lucide-react";
import type { ReactNode } from "react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/base/card";
import { getPayments, type Payment } from "@/lib/endpoints/paymentFns";
import { getAllGeneralProvidersFn } from "@/lib/endpoints/providersFns";
import { Avatar, AvatarFallback } from "@/components/base/avatar";
import { Badge } from "@/components/base/badge";
import { useAuthState } from "@/features/auth/context/useAuthState";
import { ADMIN_ROLES } from "@/lib/constants";
import AdvancedPagination from "@/components/widget/advancedPagination";
import { useAvatarUrl } from "@/hooks/userAvatarUrl";
import { useGeneralUser } from "@/lib/hooks/useGeneralUsers";
import ProviderPaymentsSkeleton from "./skeleton/ProviderCardSkeleton";
import dayjs from "dayjs";

const PAGE_SIZE = 20;
const badge = {
  good: "bg-green-100 text-green-800", wait: "bg-amber-100 text-amber-800",
  bad: "bg-red-100 text-red-800", neutral: "bg-slate-100 text-slate-700",
};
const formatDate = (date?: string | null) => date && dayjs(date).isValid() ? dayjs(date).format("MMM D, YYYY · h:mm A") : "Not verified";
const money = (amount?: number | null, currency?: string | null) => {
  if (amount == null) return "—";
  if (!currency) return "Currency unverified";
  try {
    const fmt = new Intl.NumberFormat(undefined, { style: "currency", currency: currency.toUpperCase() });
    return fmt.format(amount / 10 ** (fmt.resolvedOptions().maximumFractionDigits ?? 2));
  } catch { return "Currency unverified"; }
};
function payout(p: Payment) {
  if (p.status === "refunded" && ["pending","pending_payout"].includes(p.providerTransferStatus))
    return ["Not payable", badge.neutral];
  switch (p.providerTransferStatus) {
    case "pending_payout":
      if (p.reviewRequired) return ["Needs reconciliation", badge.bad];
      if (!p.payoutEligibleAt) return ["Release date unverified", badge.neutral];
      return new Date(p.payoutEligibleAt).getTime() > Date.now()
          ? ["On hold", badge.wait] : ["Awaiting scheduled release", badge.wait];
    case "payout_processing": return ["Processing / review", badge.wait];
    case "transferred": return ["Transferred to Stripe", badge.good];
    case "paid": return ["Payout posted", badge.good];
    case "payout_failed": return ["Payout failed", badge.bad];
    default: return ["Awaiting transfer", badge.neutral];
  }
}
const Row = ({ label, value }: { label: string; value: ReactNode }) => (
    <div className="flex items-start justify-between gap-3 text-sm">
      <span className="text-muted-foreground min-w-0">{label}</span>
      <span className="min-w-0 font-medium text-right break-words">{value}</span>
    </div>
);
function Payer({ userId }: { userId: string }) {
  const { data: user } = useGeneralUser(userId);
  const avatarUrl = useAvatarUrl(user?.profileImage ?? null);
  return <div className="flex items-center gap-2">
    <Avatar>{avatarUrl ? <img src={avatarUrl} alt="" className="w-full h-full object-cover" /> : <AvatarFallback>{user?.name?.[0]?.toUpperCase() ?? "?"}</AvatarFallback>}</Avatar>
    <span className="text-xs text-muted-foreground">{user?.name ?? "Customer"}</span>
  </div>;
}
function PaymentCard({ payment: p }: { payment: Payment }) {
  const [expanded, setExpanded] = useState(false);
  const detailsId = useId();
  const [payoutLabel, payoutColor] = payout(p);
  const refunded = p.refundedAmount ?? 0;
  const gross = p.amount_gross ?? p.amount;
  const captured = p.status === "succeeded" || p.status === "refunded";
  const customerLabel = p.status === "refunded"
      ? "Refunded"
      : refunded > 0
          ? "Partially refunded"
          : p.status === "succeeded" ? "Succeeded" : p.status ?? "Unknown";
  const isReleased = ["transferred", "paid"].includes(p.providerTransferStatus);
  const elig = p.refundEligibility;
  const refundLabel = elig?.eligible
      ? "Eligible to request"
      : elig?.requiresReview ? "Review required" : "Not eligible";
  const refundColor = elig?.eligible ? badge.good : elig?.requiresReview ? badge.wait : badge.neutral;
  const customerColor = p.status === "failed" ? badge.bad
      : p.status === "refunded" || refunded > 0 ? badge.neutral
          : captured ? badge.good : badge.wait;

  return (
      <Card className="min-w-0 self-start rounded-xl">
        <CardHeader className="px-4 pt-4 pb-3 space-y-2">
          <div className="flex items-start justify-between gap-2">
            <CardTitle className="min-w-0 break-words text-sm leading-snug">
              {p.serviceName || "Payment"}
            </CardTitle>
            <Badge className={`${customerColor} shrink-0`}>{customerLabel}</Badge>
          </div>
          {p.userId && <Payer userId={p.userId} />}
        </CardHeader>

        <CardContent className="px-4 pb-3 pt-0">
          {/* Compact summary: financial states remain separate. */}
          <div className="grid grid-cols-2 gap-3 rounded-lg bg-muted/40 p-3">
            <div className="min-w-0">
              <p className="text-xs text-muted-foreground">Customer payment</p>
              <p className="mt-1 text-xl font-semibold tracking-tight break-words">
                {money(gross, p.currency)}
              </p>
            </div>
            <div className="min-w-0 border-l pl-3">
              <p className="text-xs text-muted-foreground">Provider entitlement</p>
              <p className="mt-1 text-xl font-semibold tracking-tight break-words">
                {money(p.provider_amount, p.currency)}
              </p>
            </div>
          </div>

          <div className="mt-3 flex items-center gap-1.5 text-xs text-muted-foreground">
            <Calendar className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>{captured ? formatDate(p.customerPaidAt) : "Not paid"}</span>
          </div>

          {refunded > 0 && (
              <div className="mt-2 text-sm">
                <Row label="Refunded" value={money(refunded, p.currency)} />
              </div>
          )}
          {!!p.pendingRefundAmount && (
              <div className="mt-2 text-sm">
                <Row label="Pending refund" value={money(p.pendingRefundAmount, p.currency)} />
              </div>
          )}

          <div className="mt-3 space-y-2">
            <Row label="Payout" value={<Badge className={payoutColor}>{payoutLabel}</Badge>} />
            {isReleased && (
                <Row label="Released (settlement)" value={money(p.actualPayoutAmount, p.payoutCurrency)} />
            )}
            <Row label="Refund" value={<Badge className={refundColor}>{refundLabel}</Badge>} />
          </div>

          {/* CSS grid animation supports dynamic heights without a fixed maximum. */}
          <div
              id={detailsId}
              aria-hidden={!expanded}
              className={`grid transition-[grid-template-rows,opacity] duration-300 ease-in-out motion-reduce:transition-none ${expanded ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0"}`}
          >
            <div className="min-h-0 overflow-hidden">
              <div className="mt-4 space-y-4 border-t pt-4 pb-1">
                <section className="space-y-2">
                  <p className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">Customer payment</p>
                  <Row label="Customer paid at" value={captured ? formatDate(p.customerPaidAt) : "Not paid"} />
                  {refunded > 0 && (
                      <Row label="Remaining charge" value={money(gross == null ? null : Math.max(0, gross - refunded), p.currency)} />
                  )}
                </section>

                <section className="space-y-2 border-t pt-3">
                  <p className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">Provider payout</p>
                  <Row label={isReleased ? "Recorded entitlement" : "Provider entitlement"} value={money(p.provider_amount, p.currency)} />
                  <Row label="Original commission" value={money(p.platform_fee_amount, p.currency)} />
                  <Row label="Payout method" value={p.payoutType === "connect" ? "Stripe Connect" : p.payoutType === "global_payouts" ? "Global Payouts" : "Not verified"} />
                  <Row label="Release eligible at" value={formatDate(p.payoutEligibleAt)} />
                  {p.payoutInitiatedAt && <Row label="Payout initiated" value={formatDate(p.payoutInitiatedAt)} />}
                  <Row label={p.providerTransferStatus === "paid" ? "Payout posted at" : "Transferred at"} value={isReleased ? formatDate(p.providerTransferredAt) : "Not yet released"} />
                  {isReleased && !p.providerTransferredAt && p.payoutObservedAt && (
                      <Row label="Confirmed by system at" value={formatDate(p.payoutObservedAt)} />
                  )}
                  {p.providerTransferStatus === "transferred" && (
                      <p className="text-xs leading-relaxed text-muted-foreground">
                        Transferred to the connected Stripe balance; bank arrival is not tracked.
                      </p>
                  )}
                  {p.providerTransferStatus === "paid" && (
                      <p className="text-xs leading-relaxed text-muted-foreground">
                        Stripe payout posted; final bank credit is not independently verified.
                      </p>
                  )}
                </section>

                <section className="space-y-2 border-t pt-3">
                  <p className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">Refund</p>
                  <Row label="Refund window ends" value={formatDate(p.refundEligibleUntil)} />
                  <Row label="Refund status" value={(p.refundStatus ?? "unknown").replaceAll("_", " ")} />
                  {p.refundedAt && <Row label="Last confirmed refund event" value={formatDate(p.refundedAt)} />}
                  <p className="text-xs leading-relaxed text-muted-foreground">{elig?.reason ?? "Eligibility not verified"}</p>
                </section>
              </div>
            </div>
          </div>

          <button
              type="button"
              aria-expanded={expanded}
              aria-controls={detailsId}
              onClick={() => setExpanded(v => !v)}
              className="mt-3 flex w-full items-center justify-center gap-1.5 border-t pt-3 pb-1 text-sm font-medium text-primary hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
          >
            {expanded ? "Show less" : "View details"}
            <ChevronDown className={`h-4 w-4 transition-transform duration-300 motion-reduce:transition-none ${expanded ? "rotate-180" : ""}`} aria-hidden="true" />
          </button>
        </CardContent>
      </Card>
  );
}

type ProviderOption = { id: string; name: string };

function FreelancerDropdown({
                              providers, value, onChange,
                            }: {
  providers: ProviderOption[];
  value: string;
  onChange: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const listId = useId();
  const options = [{ id: "", name: "All freelancers" }, ...providers];
  const selected = options.find(p => p.id === value);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!containerRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  return (
      <div ref={containerRef} className="relative w-full sm:w-80">
        <button
            ref={triggerRef}
            type="button"
            aria-expanded={open}
            aria-controls={listId}
            onClick={() => setOpen(v => !v)}
            className="flex w-full items-center justify-between gap-3 rounded-full border bg-background px-4 py-3 text-left text-sm transition-colors hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
        >
        <span className="min-w-0 truncate">
          <b>Freelancer:</b>{" "}{selected?.name ?? "Selected freelancer"}
        </span>
          <ChevronDown className={`h-4 w-4 shrink-0 transition-transform duration-200 motion-reduce:transition-none ${open ? "rotate-180" : ""}`} aria-hidden="true" />
        </button>

        {open && (
            <div
                id={listId}
                className="absolute right-0 z-30 mt-1 max-h-72 w-full overflow-y-auto rounded-xl border bg-background p-1 shadow-lg"
            >
              {options.map(p => (
                  <button
                      key={p.id}
                      type="button"
                      aria-pressed={value === p.id}
                      onClick={() => {
                        onChange(p.id);
                        setOpen(false);
                        triggerRef.current?.focus();
                      }}
                      className={`flex w-full items-center justify-between gap-2 rounded-lg px-4 py-2.5 text-left text-sm transition-colors hover:bg-primary-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary ${value === p.id ? "bg-primary-50 font-medium" : ""}`}
                  >
                    <span className="min-w-0 truncate">{p.name}</span>
                    {value === p.id && <Check className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />}
                  </button>
              ))}
            </div>
        )}
      </div>
  );
}

export default function ProviderPaymentsMerged() {
  const { id: userId, role } = useAuthState();
  const isAdmin = role === ADMIN_ROLES.ADMIN || String(role) === "root";
  const [providers, setProviders] = useState<{id: string; name: string}[]>([]);
  const [providerId, setProviderId] = useState("");
  const [payments, setPayments] = useState<Payment[]>([]);
  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);
  useEffect(() => {
    if (!isAdmin) return;
    let active = true;
    getAllGeneralProvidersFn({ limit: 500, offset: 0 }).then(res => {
      if (active) setProviders(res.data ?? []);
    }).catch(() => { if (active) setProviders([]); });
    return () => { active = false; };
  }, [isAdmin]);
  useEffect(() => {
    if (!role || !userId) return;
    let active = true;
    setLoading(true); setError(""); setPayments([]);
    getPayments({ limit: PAGE_SIZE, offset: (page-1)*PAGE_SIZE, ...(isAdmin && providerId ? {providerId} : {}) })
        .then(res => { if (active) { setPayments(res.data ?? []); setTotal(res.meta?.total ?? 0); } })
        .catch(() => { if (active) { setError("Unable to load payments. Please try again."); setTotal(0); } })
        .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [role,userId,isAdmin,providerId,page,reload]);
  if (!role) return null;
  return <div className="space-y-4">
    <div className="flex flex-wrap items-center justify-end gap-3">
      {isAdmin && (
          <FreelancerDropdown
              providers={providers}
              value={providerId}
              onChange={id => { setProviderId(id); setPage(1); }}
          />
      )}
      <button
          type="button"
          onClick={() => setReload(v => v + 1)}
          disabled={loading}
          className="inline-flex items-center gap-2 rounded-full border px-4 py-3 text-sm transition-colors hover:bg-muted/40 disabled:opacity-50"
      >
        <RefreshCw className={`h-4 w-4 ${loading ? "animate-spin motion-reduce:animate-none" : ""}`} aria-hidden="true" />
        Refresh
      </button>
    </div>
    {loading ? <ProviderPaymentsSkeleton count={3} /> : error ? <div role="alert" className="border rounded-lg p-4 text-red-700">{error}</div> :
        payments.length ? <div className="grid items-start gap-4 grid-cols-1 sm:grid-cols-2 lg:grid-cols-3">{payments.map(p => <PaymentCard key={p.id} payment={p} />)}</div> :
            <div className="border rounded-xl p-8 text-center text-muted-foreground">No payments available</div>}
    {!loading && !error && total > PAGE_SIZE && <AdvancedPagination currentPage={page} totalPages={Math.ceil(total/PAGE_SIZE)} onChange={setPage} />}
  </div>;
}
