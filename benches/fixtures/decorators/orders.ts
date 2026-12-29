import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Param,
  ParseIntPipe,
  Post,
  Put,
  Query,
  UseGuards,
} from "@nestjs/common";
import { ApiOperation, ApiResponse, ApiTags } from "@nestjs/swagger";
import { InjectRepository } from "@nestjs/typeorm";
import { IsArray, IsEnum, IsInt, IsOptional, IsString, Max, Min, ValidateNested } from "class-validator";
import { Type } from "class-transformer";
import {
  Column,
  CreateDateColumn,
  DataSource,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  OneToMany,
  PrimaryGeneratedColumn,
  Repository,
  UpdateDateColumn,
} from "typeorm";
import type { FindOptionsWhere, QueryRunner } from "typeorm";

import { AuthGuard, CurrentUser } from "../auth";
import type { Clock } from "../clock";
import { Customer } from "../customers/customer.entity";

export enum OrderStatus {
  Draft = "draft",
  Placed = "placed",
  Paid = "paid",
  Shipped = "shipped",
  Cancelled = "cancelled",
}

const enum Limit {
  Default = 20,
  Page = Default * 5,
  Items = 1 << 8,
}

/** Which status an order may go to from each other. */
const TRANSITIONS: Readonly<Record<OrderStatus, readonly OrderStatus[]>> = {
  [OrderStatus.Draft]: [OrderStatus.Placed, OrderStatus.Cancelled],
  [OrderStatus.Placed]: [OrderStatus.Paid, OrderStatus.Cancelled],
  [OrderStatus.Paid]: [OrderStatus.Shipped, OrderStatus.Cancelled],
  [OrderStatus.Shipped]: [],
  [OrderStatus.Cancelled]: [],
};

@Entity({ name: "orders" })
@Index(["customer", "status"])
export class Order {
  @PrimaryGeneratedColumn()
  id!: number;

  @ManyToOne(() => Customer, (customer) => customer.orders, { nullable: false })
  @JoinColumn({ name: "customer_id" })
  customer!: Customer;

  @Column({ type: "enum", enum: OrderStatus, default: OrderStatus.Draft })
  status: OrderStatus = OrderStatus.Draft;

  @OneToMany(() => OrderItem, (item) => item.order, { cascade: true, eager: true })
  items!: OrderItem[];

  @Column({ type: "text", nullable: true })
  note: string | null = null;

  @CreateDateColumn()
  readonly createdAt!: Date;

  @UpdateDateColumn()
  readonly updatedAt!: Date;

  get total(): number {
    return (this.items ?? []).reduce((sum, { price, quantity }) => sum + price * quantity, 0);
  }
}

@Entity({ name: "order_items" })
export class OrderItem {
  @PrimaryGeneratedColumn("uuid")
  id!: string;

  @ManyToOne(() => Order, (order) => order.items, { onDelete: "CASCADE" })
  order!: Order;

  @Column()
  sku!: string;

  @Column({ type: "int", unsigned: true })
  quantity = 1;

  @Column({ type: "decimal", precision: 10, scale: 2 })
  price!: number;
}

export class OrderItemDto {
  @IsString()
  sku!: string;

  @IsInt()
  @Min(1)
  @Max(999)
  quantity!: number;
}

export class CreateOrderDto {
  @IsInt()
  customerId!: number;

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => OrderItemDto)
  items!: OrderItemDto[];

  @IsOptional()
  @IsString()
  note?: string;
}

export class ListOrdersDto {
  @IsOptional()
  @IsEnum(OrderStatus)
  status?: OrderStatus;

  @IsOptional()
  @Type(() => Number)
  @Min(0)
  offset: number = 0;

  @IsOptional()
  @Type(() => Number)
  @Max(Limit.Page)
  limit: number = Limit.Default;
}

type Prices = Map<OrderItem["sku"], number>;

@Injectable()
export class OrdersService {
  private readonly logger = new Logger(OrdersService.name);

  constructor(
    @InjectRepository(Order) private readonly orders: Repository<Order>,
    @InjectRepository(Customer) private readonly customers: Repository<Customer>,
    @Inject("CLOCK") private readonly clock: Clock,
    private readonly dataSource: DataSource,
  ) {}

  async list({ status, offset, limit }: ListOrdersDto): Promise<{ orders: Order[]; count: number }> {
    const where: FindOptionsWhere<Order> = status ? { status } : {};
    const [orders, count] = await this.orders.findAndCount({
      where,
      order: { createdAt: "DESC" },
      skip: offset,
      take: limit,
    });
    return { orders, count };
  }

  async get(id: number): Promise<Order> {
    const order = await this.orders.findOne({ where: { id }, relations: { customer: true } });
    if (!order) throw new NotFoundException(`Order ${id} does not exist`);
    return order;
  }

  async create({ customerId, items, note }: CreateOrderDto): Promise<Order> {
    if (items.length > Limit.Items) {
      throw new BadRequestException(`An order has at most ${Limit.Items} items`);
    }
    const customer = await this.customers.findOneByOrFail({ id: customerId });
    return this.transaction(async (runner) => {
      const prices = await this.prices(runner, items);
      const order = this.orders.create({
        customer,
        note: note?.trim() || null,
        items: items.map((item) => ({ ...item, price: prices.get(item.sku)! })),
      });
      return runner.manager.save(order);
    });
  }

  async transition(id: number, to: OrderStatus): Promise<Order> {
    const order = await this.get(id);
    if (!TRANSITIONS[order.status].includes(to)) {
      throw new BadRequestException(`Order ${id} cannot go from ${order.status} to ${to}`);
    }
    this.logger.log(`${this.clock.now().toISOString()} order ${id}: ${order.status} -> ${to}`);
    order.status = to;
    return this.orders.save(order);
  }

  private async prices(runner: QueryRunner, items: readonly OrderItemDto[]): Promise<Prices> {
    const skus = [...new Set(items.map(({ sku }) => sku))];
    const rows = (await runner.query("SELECT sku, price FROM products WHERE sku = ANY($1)", [
      skus,
    ])) as { sku: string; price: string }[];
    const prices: Prices = new Map(rows.map(({ sku, price }) => [sku, Number(price)] as const));
    const missing = skus.filter((sku) => !prices.has(sku));
    if (missing.length > 0) {
      throw new BadRequestException(`Unknown products: ${missing.join(", ")}`);
    }
    return prices;
  }

  private async transaction<T>(run: (runner: QueryRunner) => Promise<T>): Promise<T> {
    const runner = this.dataSource.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    try {
      const result = await run(runner);
      await runner.commitTransaction();
      return result;
    } catch (error: unknown) {
      await runner.rollbackTransaction();
      this.logger.error("Rolled back", error instanceof Error ? error.stack : String(error));
      throw error;
    } finally {
      await runner.release();
    }
  }
}

@ApiTags("orders")
@Controller("orders")
@UseGuards(AuthGuard)
export class OrdersController {
  constructor(private readonly service: OrdersService) {}

  @Get()
  @ApiOperation({ summary: "List orders, newest first" })
  list(@Query() query: ListOrdersDto) {
    return this.service.list(query);
  }

  @Get(":id")
  @ApiResponse({ status: 200, type: Order })
  @ApiResponse({ status: 404, description: "No such order" })
  get(@Param("id", ParseIntPipe) id: number): Promise<Order> {
    return this.service.get(id);
  }

  @Post()
  @HttpCode(201)
  create(@Body() body: CreateOrderDto, @CurrentUser("id") userId: number): Promise<Order> {
    return this.service.create({ ...body, customerId: body.customerId ?? userId });
  }

  @Put(":id/status/:status")
  update(
    @Param("id", ParseIntPipe) id: number,
    @Param("status") status: OrderStatus,
  ): Promise<Order> {
    return this.service.transition(id, status);
  }

  @Delete(":id")
  @HttpCode(204)
  async cancel(@Param("id", ParseIntPipe) id: number): Promise<void> {
    await this.service.transition(id, OrderStatus.Cancelled);
  }
}
