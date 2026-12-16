import { Injectable } from '@nestjs/common';
import { RastaError, getContext } from '@rasta/nest-common';
import { InventoryAccess, type Acting } from '../access/access';
import { SERVICE_NAME } from '../config/env';
import { EventPublisher, ID_PREFIX, newId } from '../events/publisher';
import { inventoryCommandsTotal } from '../observability/metrics';
import { CommandRunner } from '../shared/command-runner';
import { pageOf, warehouseIdSchema, type CursorPage } from '../shared/dto';
import type { ClaimFence } from '../shared/idempotency';
import {
  warehouseViewSchema,
  type CreateWarehouseDto,
  type ListWarehousesQuery,
  type WarehouseView,
} from './dto';
import { toWarehouseView } from './views';
import { WarehouseRepository } from './warehouse.repository';

const INITIAL_VERSION = 1;

/**
 * Warehouses (ADR-056 § 5): created by an operator of the organization that will own and operate
 * the warehouse — any organization, never assumed to be a union — and read by its own people.
 * Every other organization finds them `404`.
 */
@Injectable()
export class WarehouseService {
  constructor(
    private readonly warehouses: WarehouseRepository,
    private readonly access: InventoryAccess,
    private readonly publisher: EventPublisher,
    private readonly runner: CommandRunner,
  ) {}

  /**
   * Check before any key access and again at execution or replay. A body that names
   * another organization is refused `403` (ADR-056 § 5, negative test 5): the resource does not
   * exist yet, so there is nothing to hide behind a `404` — the caller simply may not act for it.
   */
  assertCanCreate(dto: CreateWarehouseDto): Acting {
    const acting = this.access.assertOperator();
    if (dto.organizationId !== undefined && dto.organizationId !== acting.organizationId) {
      inventoryCommandsTotal.inc({
        service: SERVICE_NAME,
        command: 'create_warehouse',
        outcome: 'refused',
      });
      throw RastaError.forbidden(
        'A warehouse is created for the organization the request acts for, and no other',
      );
    }

    return acting;
  }

  async create(dto: CreateWarehouseDto, fence: ClaimFence<WarehouseView>): Promise<WarehouseView> {
    const acting = this.assertCanCreate(dto);
    // The warehouse, its event and the stored answer in one transaction — the stock commands'
    // own (`CommandRunner`), so a pool with no connection left after the claim was taken is the
    // same retryable 409, never a 500. It writes no balance: no balance CHECK to translate.
    return this.runner.run('create_warehouse', fence, null, async (tx, at) => {
      const row = await this.warehouses.insert(tx, {
        id: newId(ID_PREFIX.warehouse),
        organizationId: acting.organizationId,
        name: dto.name,
        location: dto.location ?? null,
        actor: acting.userId,
        correlationId: getContext().correlationId,
        at,
      });
      await this.publisher.enqueue(tx, {
        eventName: 'WAREHOUSE_CREATED',
        aggregateId: row.id,
        organizationId: row.organizationId,
        occurredAt: at,
        payload: {
          warehouseId: row.id,
          organizationId: row.organizationId,
          createdBy: acting.userId,
          createdAt: at.toISOString(),
        },
      });
      return toWarehouseView(row);
    });
  }

  async get(id: string): Promise<WarehouseView> {
    const { organizationId } = this.access.assertReader();
    const row = await this.warehouses.find(organizationId, id);
    if (!row) throw RastaError.notFound('Warehouse', id);
    return toWarehouseView(row);
  }

  async list(query: ListWarehousesQuery): Promise<CursorPage<WarehouseView>> {
    const { organizationId } = this.access.assertReader();
    const rows = await this.warehouses.list(organizationId, {
      ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
      limit: query.limit,
    });
    return pageOf(rows, query.limit, toWarehouseView);
  }

  /** Until warehouses gain a lifecycle (Q-108), the initial row is the creation record. */
  async verifyReplay(dto: CreateWarehouseDto, stored: unknown): Promise<void> {
    const { organizationId, userId } = this.assertCanCreate(dto);
    const invalid = (): RastaError => RastaError.internal('Invalid stored warehouse creation');
    const parsed = warehouseViewSchema.safeParse(stored);
    if (!parsed.success) throw invalid();
    const view = parsed.data;
    if (
      !warehouseIdSchema.safeParse(view.id).success ||
      view.organizationId !== organizationId ||
      view.name !== dto.name ||
      view.location?.latitude !== dto.location?.latitude ||
      view.location?.longitude !== dto.location?.longitude ||
      view.version !== INITIAL_VERSION ||
      view.updatedAt !== view.createdAt
    )
      throw invalid();

    const row = await this.warehouses.find(organizationId, view.id);
    if (
      !row ||
      row.id !== view.id ||
      row.organizationId !== organizationId ||
      row.createdBy !== userId ||
      row.name !== view.name ||
      row.latitude !== (view.location?.latitude ?? null) ||
      row.longitude !== (view.location?.longitude ?? null) ||
      row.status !== view.status ||
      row.version !== view.version ||
      row.createdAt.toISOString() !== view.createdAt ||
      row.updatedAt.toISOString() !== view.updatedAt
    )
      throw invalid();
  }
}
