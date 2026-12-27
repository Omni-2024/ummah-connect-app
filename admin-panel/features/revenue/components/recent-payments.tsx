"use client";

import {
    Card,
    CardHeader,
    CardTitle,
    CardContent,
} from "@/components/base/card";
import type { Payment } from "@/lib/endpoints/paymentFns";

interface RecentPaymentsProps {
    payments: Payment[];
}

const formatAmount = (
    amount?: number | null,
    currency?: string | null,
) => {
    if (amount == null) return "—";
    if (!currency) return "Currency unverified";

    try {
        const formatter = new Intl.NumberFormat("en-US", {
            style: "currency",
            currency: currency.toUpperCase(),
        });

        const decimals =
            formatter.resolvedOptions().maximumFractionDigits ?? 2;

        return formatter.format(amount / 10 ** decimals);
    } catch {
        return "Currency unverified";
    }
};

export default function RecentPayments({
                                           payments,
                                       }: RecentPaymentsProps) {
    return (
        <Card>
            <CardHeader>
                <CardTitle>Recent Payments</CardTitle>
            </CardHeader>

            <CardContent>
                {payments.length === 0 ? (
                    <p className="text-sm text-muted-foreground">
                        No recent payments found
                    </p>
                ) : (
                    <div className="overflow-x-auto">
                        <table className="w-full text-sm">
                            <thead className="border-b">
                            <tr className="text-left">
                                <th className="p-2">Service</th>
                                <th className="p-2">Amount</th>
                                <th className="p-2">Payout Method</th>
                                <th className="p-2">Status</th>
                                <th className="p-2">Paid Date</th>
                            </tr>
                            </thead>

                            <tbody>
                            {payments.map((p) => (
                                <tr
                                    key={p.id}
                                    className="border-b last:border-0"
                                >
                                    <td className="p-2">
                                        {p.serviceName ?? "N/A"}
                                    </td>

                                    <td className="p-2">
                                        {formatAmount(
                                            p.amount_gross ?? p.amount,
                                            p.currency,
                                        )}
                                    </td>

                                    <td className="p-2">
                                        {p.payoutType === "connect"
                                            ? "Stripe Connect"
                                            : p.payoutType === "global_payouts"
                                                ? "Global Payouts"
                                                : "Not verified"}
                                    </td>

                                    <td className="p-2 capitalize">
                                        {p.refundStatus === "partially_refunded"
                                            ? "Partially refunded"
                                            : p.status ?? "Unknown"}
                                    </td>

                                    <td className="p-2">
                                        {p.customerPaidAt
                                            ? new Date(
                                                p.customerPaidAt,
                                            ).toLocaleDateString()
                                            : "Not verified"}
                                    </td>
                                </tr>
                            ))}
                            </tbody>
                        </table>
                    </div>
                )}
            </CardContent>
        </Card>
    );
}