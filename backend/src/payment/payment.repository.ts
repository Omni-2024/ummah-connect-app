import { Injectable, ConflictException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';

import { PaymentEntity } from './payment.entity';
import { Service } from '../services/entities/service.entity';
import { UserEntity } from '../users/entities/user.entity';
import { UserRole } from '../users/entities/abstract.user.entity';
import { In, IsNull, LessThanOrEqual, MoreThan, Repository } from 'typeorm';
import { ProviderTransferStatus } from './dto/payment.dto';

export type AggregateArgs = {
  start: string;
  end: string;
  groupBy: 'none' | 'day' | 'week' | 'month';
  topLimit: number;
  scope: { mode: 'GLOBAL' } | { mode: 'PROVIDER'; providerId: string };
};

export type AggregateReturn = {
  totals: {
    revenue: number;
    paymentsCount: number;
    registeredUsers: number;
    registeredProviders: number;
  };
  topServices: Array<{
    serviceId: string;
    serviceName: string | null;
    orders: number;
    revenue: number;
  }>;
  topProviders: Array<{ providerId: string; orders: number; revenue: number }>;
  series: Array<{ period: string; revenue: number; paymentsCount: number }>;
};

@Injectable()
export class PaymentRepository {
  constructor(
    @InjectRepository(PaymentEntity)
    private readonly paymentRepository: Repository<PaymentEntity>,
    @InjectRepository(UserEntity)
    private readonly userRepo: Repository<UserEntity>,
  ) {}

  async getPaymentById(id: string): Promise<any> {
    const payment = await this.paymentRepository.findOne({ where: { id } });
    return payment;
  }

  async getPaymentByPaymentIntend(id: string): Promise<any> {
    const payment = await this.paymentRepository.findOne({
      where: { paymentIntent: id },
    });
    return payment;
  }

  async createPayment(
    paymentData: Partial<PaymentEntity>,
  ): Promise<PaymentEntity> {
    const payment = this.paymentRepository.create(paymentData);
    return await this.paymentRepository.save(payment);
  }

  async updatePayment(
    id: string,
    updatePaymentDto: Partial<PaymentEntity>,
  ): Promise<PaymentEntity> {
    await this.paymentRepository.update({ id }, updatePaymentDto);
    return await this.getPaymentById(id);
  }

  // All webhook merges use the same row lock. Success replays cannot reset
  // payout state or overwrite refunded principal.
  async upsertPayment(
    data: Partial<PaymentEntity>,
  ): Promise<PaymentEntity | null> {
    if (!data.paymentIntent) throw new Error('Missing Stripe PaymentIntent ID');
    return this.paymentRepository.manager.transaction(async (manager) => {
      const repo = manager.getRepository(PaymentEntity);
      await repo
        .createQueryBuilder()
        .insert()
        .values({ paymentIntent: data.paymentIntent })
        .orIgnore()
        .execute();
      const row = await repo.findOneOrFail({
        where: { paymentIntent: data.paymentIntent },
        lock: { mode: 'pessimistic_write' },
      });
      const next = { ...data };
      delete next.id;
      delete next.paymentIntent;
      // Keep historical immutable facts, and never reset the financial state.
      const immutable = [
        'customerPaidAt',
        'payoutEligibleAt',
        'refundEligibleUntil',
        'providerIdAtPurchase',
        'currency',
        'payoutType',
        'amount_gross',
        'platform_fee_amount',
        'userId',
        'serviceId',
        'chargeId',
      ] as const;
      for (const key of immutable) {
        if (row[key] != null) {
          if (key === 'chargeId' && next[key] && row[key] !== next[key])
            throw new ConflictException('Conflicting successful charge');
          delete next[key];
        }
      }
      if (row.provider_amount != null) delete next.provider_amount;
      if (row.reviewRequired) delete next.reviewRequired;
      if (row.providerTransferStatus !== 'pending' || row.status === 'refunded')
        delete next.providerTransferStatus;
      if (
        row.status === 'refunded' ||
        (row.status === 'succeeded' && next.status !== 'refunded')
      )
        delete next.status;
      if (Object.keys(next).length) await repo.update(row.id, next);
      return repo.findOneBy({ id: row.id });
    });
  }

  async listScoped(
    scope: {
      userId?: string;
      providerId?: string;
      serviceId?: string;
      id?: string;
    },
    limit = 20,
    offset = 0,
  ) {
    const where: any = {};
    if (scope.userId) where.userId = scope.userId;
    if (scope.providerId) where.providerIdAtPurchase = scope.providerId;
    if (scope.serviceId) where.serviceId = scope.serviceId;
    if (scope.id) where.id = scope.id;
    const [data, total] = await this.paymentRepository.findAndCount({
      where,
      order: { createdAt: 'DESC', id: 'DESC' },
      take: limit,
      skip: offset,
    });
    return { data, meta: { total, limit, offset } };
  }

  async claimRefund(id: string, operationId: string): Promise<boolean> {
    return this.paymentRepository.manager.transaction(async (manager) => {
      const repo = manager.getRepository(PaymentEntity);
      const result = await repo.update(
        {
          id,
          status: 'succeeded',
          refundOperationId: IsNull(),
          pendingRefundAmount: 0,
          reviewRequired: false,
          providerTransferStatus: In([
            'pending',
            'pending_payout',
            'transferred',
            'paid',
            'payout_failed',
          ]),
        },
        { refundOperationId: operationId },
      );
      if (result.affected !== 1) return false;
      // A previously submitted request ID may never be reused, even after the
      // row's active claim is released. Duplicate requests roll back this claim.
      const inserted = await manager.query(
        'INSERT INTO "payment_refund_operation" ("id","payment_id") VALUES ($1,$2) ON CONFLICT DO NOTHING RETURNING "id"',
        [operationId, id],
      );
      if (!inserted.length)
        throw new ConflictException(
          'Refund request ID already used; inspect current refund status',
        );
      return true;
    });
  }

  async finishRefund(id: string, operationId: string, reviewRequired = false) {
    await this.paymentRepository.update(
      { id, refundOperationId: operationId },
      {
        refundOperationId: null as any,
        ...(reviewRequired ? { reviewRequired: true } : {}),
      },
    );
  }

  // Fetch the current Stripe refund list while holding the same row lock so
  // reordered webhook events cannot overwrite a newer snapshot.
  async reconcileRefunds(
    paymentIntent: string,
    fetchSnapshot: (row: PaymentEntity) => Promise<Partial<PaymentEntity>>,
  ) {
    return this.paymentRepository.manager.transaction(async (manager) => {
      const repo = manager.getRepository(PaymentEntity);
      const row = await repo.findOne({
        where: { paymentIntent },
        lock: { mode: 'pessimistic_write' },
      });
      if (!row) throw new Error('Payment missing; retry refund webhook');
      const patch = await fetchSnapshot(row);
      await repo.update(row.id, patch);
    });
  }

  async getByCharge(chargeId: string) {
    return this.paymentRepository.findOneBy({ chargeId });
  }

  async deletePayment(id: string): Promise<void> {
    await this.paymentRepository.delete({ id });
  }

  // async getAllPayments(): Promise<PaymentEntity[]> {
  //   return await this.paymentRepository.find();
  // }

  // Method to get all payments by userId
  // async findAllByUserId(userId: string): Promise<PaymentEntity[]> {
  //   return this.paymentRepository.find({ where: { userId } });
  // }

  async getAllPayments({
    limit,
    offset,
  }: {
    limit?: number;
    offset?: number;
  }): Promise<{ paymentList: PaymentEntity[]; count: number }> {
    try {
      const options: FindOptions = {};
      if (limit && limit > 0) {
        options.take = limit;
      }
      if (offset && offset > 0) {
        options.skip = offset;
      }
      const [paymentList, count] = await this.paymentRepository.findAndCount({
        ...options,
      });

      return { paymentList, count };
    } catch (error) {
      throw error;
    }
  }

  async findAllByUserId({
    query,
    limit,
    offset,
  }: {
    query?: string;
    limit?: number;
    offset?: number;
  }): Promise<{ paymentList: PaymentEntity[]; count: number }> {
    try {
      const options: FindOptions = {};
      if (limit && limit > 0) {
        options.take = limit;
      }
      if (offset && offset > 0) {
        options.skip = offset;
      }
      const [paymentList, count] = await this.paymentRepository.findAndCount({
        ...options,
        where: [{ userId: query }],
      });

      return { paymentList, count };
    } catch (error) {
      throw error;
    }
  }

  async findAllByServiceId(serviceId: string): Promise<PaymentEntity[]> {
    return this.paymentRepository.find({ where: { serviceId } });
  }

  async findOneByServiceIdAndUserId(
    serviceId: string,
    userId: string,
  ): Promise<PaymentEntity | null> {
    return this.paymentRepository.findOne({
      where: {
        serviceId,
        userId,
      },
      order: {
        createdAt: 'DESC', // 👈 latest record
      },
    });
  }

  async aggregateStats(args: AggregateArgs): Promise<AggregateReturn> {
    const { start, end, groupBy, topLimit, scope } = args;

    const amountField =
      scope.mode === 'GLOBAL' ? 'p.platform_fee_amount' : 'p.provider_amount';

    // base payments query
    const baseQB = this.paymentRepository
      .createQueryBuilder('p')
      .leftJoin(Service, 's', 's._id = p.service_id')
      .where('p.created_at >= :start', { start })
      .andWhere('p.created_at < :end', { end })
      .andWhere('p.status = :ok', { ok: 'succeeded' });

    if (scope.mode === 'PROVIDER') {
      baseQB.andWhere('p.providerIdAtPurchase = :providerId', {
        providerId: scope.providerId,
      });
    }

    // payments-based totals (revenue, orders)
    const payTotals = await baseQB
      .clone()
      .select(`(COALESCE(SUM(${amountField}), 0) / 100.0)::numeric`, 'revenue')
      .addSelect('COUNT(*)', 'paymentsCount')
      .getRawOne<{
        revenue: string | number;
        paymentsCount: string | number;
      }>();

    // registrations (ONLY thing we report for users/providers)
    const [registeredUsers, registeredProviders] = await Promise.all([
      this.userRepo
        .createQueryBuilder('u')
        .where('u.role = :role', { role: UserRole.USER })
        .andWhere('u.created_at >= :start', { start })
        .andWhere('u.created_at < :end', { end })
        .getCount(),
      this.userRepo
        .createQueryBuilder('u')
        .where('u.role = :role', { role: UserRole.BUSINESS_ADMIN })
        .andWhere('u.created_at >= :start', { start })
        .andWhere('u.created_at < :end', { end })
        .getCount(),
    ]);

    const totals = {
      revenue: Number(payTotals?.revenue ?? 0),
      paymentsCount: Number(payTotals?.paymentsCount ?? 0),
      registeredUsers,
      registeredProviders,
    };

    // top services
    const topServicesRaw = await baseQB
      .clone()
      .select('p.service_id', 'serviceId')
      .addSelect('MAX(p.serviceName)', 'serviceName')
      .addSelect('COUNT(*)', 'orders')
      .addSelect(
        `(COALESCE(SUM(${amountField}), 0) / 100.0)::numeric`,
        'revenue',
      )
      .groupBy('p.service_id')
      .orderBy('revenue', 'DESC')
      .addOrderBy('orders', 'DESC')
      .limit(topLimit)
      .getRawMany();

    const topServices = topServicesRaw.map((r: any) => ({
      serviceId: r.serviceId as string,
      serviceName: (r.serviceName as string) ?? null,
      orders: Number(r.orders),
      revenue: Number(r.revenue),
    }));

    // top providers
    const topProvidersRaw = await baseQB
      .clone()
      .select('s.provider_id', 'providerId')
      .addSelect('COUNT(*)', 'orders')
      .addSelect(
        `(COALESCE(SUM(${amountField}), 0) / 100.0)::numeric`,
        'revenue',
      )
      .andWhere('s.provider_id IS NOT NULL')
      .groupBy('s.provider_id')
      .orderBy('revenue', 'DESC')
      .addOrderBy('orders', 'DESC')
      .limit(topLimit)
      .getRawMany();

    const topProviders = topProvidersRaw.map((r: any) => ({
      providerId: r.providerId as string,
      orders: Number(r.orders),
      revenue: Number(r.revenue),
    }));

    // time series
    let series: Array<{
      period: string;
      revenue: number;
      paymentsCount: number;
    }> = [];
    if (groupBy !== 'none') {
      const trunc =
        groupBy === 'day' ? 'day' : groupBy === 'week' ? 'week' : 'month';
      const seriesRaw = await baseQB
        .clone()
        .select(`DATE_TRUNC('${trunc}', p.created_at)`, 'period')
        .addSelect(
          `(COALESCE(SUM(${amountField}), 0) / 100.0)::numeric`,
          'revenue',
        )
        .addSelect('COUNT(*)', 'paymentsCount')
        .groupBy(`DATE_TRUNC('${trunc}', p.created_at)`)
        .orderBy('period', 'ASC')
        .getRawMany();

      series = seriesRaw.map((r: any) => ({
        period: (r.period as Date).toISOString().slice(0, 10),
        revenue: Number(r.revenue),
        paymentsCount: Number(r.paymentsCount),
      }));
    }

    return { totals, topServices, topProviders, series };
  }

  // ---------------------------------------------------------------------------
  // Hold + release
  // ---------------------------------------------------------------------------

  /**
   * Held payments (Connect and Global Payouts providers) that are past the hold
   * period. chargeId is needed by the Connect release job (source_transaction).
   */
  async findPendingProviderPayouts(
    _heldBefore: Date,
  ): Promise<PaymentEntity[]> {
    // Eligibility dates are frozen at checkout success; policy changes affect new payments only.
    return this.paymentRepository.find({
      where: {
        providerTransferStatus: 'pending_payout',
        status: 'succeeded',
        provider_amount: MoreThan(0),
        payoutEligibleAt: LessThanOrEqual(new Date()),
        refundOperationId: IsNull(),
        pendingRefundAmount: 0,
        reviewRequired: false,
        stripeTransferId: IsNull(),
        stripePayoutIntentId: IsNull(),
      },
      select: [
        'id',
        'serviceId',
        'provider_amount',
        'chargeId',
        'createdAt',
        'providerIdAtPurchase',
        'payoutType',
      ],
    });
  }

  async markBatch(
    ids: string[],
    batchId: string,
    status: ProviderTransferStatus,
  ): Promise<number> {
    if (!ids.length || status !== 'payout_processing') return 0;
    const result = await this.paymentRepository.update(
      {
        id: In(ids),
        providerTransferStatus: 'pending_payout',
        status: 'succeeded',
        refundOperationId: IsNull(),
        pendingRefundAmount: 0,
        reviewRequired: false,
        provider_amount: MoreThan(0),
        payoutEligibleAt: LessThanOrEqual(new Date()),
        stripeTransferId: IsNull(),
        stripePayoutIntentId: IsNull(),
      },
      {
        providerTransferStatus: status,
        payoutBatchId: batchId,
        payoutInitiatedAt: new Date(),
      },
    );
    return result.affected ?? 0;
  }

  async markBatchByBatchId(
    batchId: string,
    status: ProviderTransferStatus,
  ): Promise<void> {
    await this.paymentRepository.update(
      { payoutBatchId: batchId, providerTransferStatus: 'payout_processing' },
      {
        providerTransferStatus: status,
        ...(status === 'pending_payout'
          ? {
              payoutBatchId: null as any,
              payoutInitiatedAt: null as any,
              plannedPayoutAmount: null as any,
              payoutCurrency: null as any,
            }
          : {}),
      },
    );
  }

  async setBatchPayout(batchId: string, payoutIntentId: string): Promise<void> {
    await this.paymentRepository.update(
      { payoutBatchId: batchId, providerTransferStatus: 'payout_processing' },
      { stripePayoutIntentId: payoutIntentId },
    );
  }

  async recordPlannedPayout(
    id: string,
    batchId: string,
    amount: number,
    currency: string,
  ) {
    const updated = await this.paymentRepository.update(
      {
        id,
        payoutBatchId: batchId,
        providerTransferStatus: 'payout_processing',
      },
      {
        plannedPayoutAmount: amount,
        payoutCurrency: currency,
      },
    );
    if (updated.affected !== 1) throw new Error('Payout claim lost');
  }

  async markBatchByPayoutIntent(
    payoutIntentId: string,
    status: ProviderTransferStatus,
    postedAt?: Date,
    confirmedAmount?: { value: number; currency: string },
  ): Promise<void> {
    await this.paymentRepository.manager.transaction(async (manager) => {
      const repo = manager.getRepository(PaymentEntity);
      const rows = await repo.find({
        where: { stripePayoutIntentId: payoutIntentId },
      });
      const amountsMatch =
        !!confirmedAmount &&
        rows.length > 0 &&
        rows.every(
          (r) =>
            r.plannedPayoutAmount != null &&
            r.payoutCurrency === confirmedAmount.currency,
        ) &&
        rows.reduce((sum, r) => sum + (r.plannedPayoutAmount ?? 0), 0) ===
          confirmedAmount.value;
      for (const entry of rows) {
        const row = await repo.findOneOrFail({
          where: { id: entry.id },
          lock: { mode: 'pessimistic_write' },
        });
        if (row.stripePayoutIntentId !== payoutIntentId) continue;
        if (row.providerTransferStatus === 'paid' && status !== 'paid') {
          await repo.update(row.id, { reviewRequired: true });
          continue;
        }
        if (status === 'paid') {
          await repo.update(row.id, {
            providerTransferStatus: 'paid',
            paidToProvider: true,
            payoutObservedAt: row.payoutObservedAt ?? new Date(),
            ...(postedAt && !row.providerTransferredAt
              ? {
                  providerTransferredAt: postedAt,
                  paidToProviderDate: postedAt,
                }
              : {}),
            ...(amountsMatch
              ? { actualPayoutAmount: row.plannedPayoutAmount }
              : { reviewRequired: true }),
          });
        } else
          await repo.update(row.id, {
            providerTransferStatus: status,
            reviewRequired: true,
          });
      }
    });
  }

  async markTransferred(
    id: string,
    transferId: string,
    created: Date,
    amount: number,
    currency: string,
  ): Promise<void> {
    await this.paymentRepository.manager.transaction(async (manager) => {
      const repo = manager.getRepository(PaymentEntity);
      const row = await repo.findOneOrFail({
        where: { id },
        lock: { mode: 'pessimistic_write' },
      });
      if (row.stripeTransferId && row.stripeTransferId !== transferId)
        throw new ConflictException('Different transfer already recorded');
      if (
        !['pending', 'payout_processing', 'transferred'].includes(
          row.providerTransferStatus,
        )
      )
        throw new ConflictException('Unexpected transfer state');
      await repo.update(id, {
        providerTransferStatus: 'transferred',
        stripeTransferId: transferId,
        providerTransferredAt: created,
        paidToProviderDate: created,
        paidToProvider: true,
        actualPayoutAmount: amount,
        payoutCurrency: currency,
        payoutObservedAt: row.payoutObservedAt ?? new Date(),
      });
    });
  }
}

interface FindOptions {
  take?: number;
  skip?: number;
}
