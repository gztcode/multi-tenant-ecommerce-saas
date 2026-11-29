import { ConflictException } from '@nestjs/common';

/**
 * 是不是 Prisma 的唯一约束冲突（P2002）。
 *
 * 刻意用 `error.code === 'P2002'` 而不是
 * `error instanceof Prisma.PrismaClientKnownRequestError`：
 * `@prisma/client` 在 CJS/ESM 混载或多处 require 时会得到不同的模块实例，
 * instanceof 于是恒为 false。
 */
export function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === 'P2002'
  );
}

/**
 * 取出 P2002 里「撞了哪个唯一约束」的线索，统一成字符串列表。
 *
 * ⚠️ 错误形状随 Prisma 版本变化，**两种都要认**：
 * - Prisma 6 及更早：`meta.target` —— 字段名数组（`['tenantId','number']`）或字符串；
 * - Prisma 7（驱动适配器）：**没有 `meta.target`**，索引名在
 *   `meta.driverAdapterError.cause.constraint.index`
 *   （形如 `invoices_tenantId_number_key`）。
 *
 * 认不出返回空数组 —— 调用方按「不确定」保守处理，不要在这里猜。
 */
export function uniqueViolationTargets(error: unknown): string[] {
  if (!isUniqueViolation(error)) {
    return [];
  }
  const meta = (error as { meta?: unknown }).meta;
  if (typeof meta !== 'object' || meta === null) {
    return [];
  }

  const targets: string[] = [];
  const target = (meta as { target?: unknown }).target;
  if (typeof target === 'string') {
    targets.push(target);
  } else if (Array.isArray(target)) {
    for (const part of target) {
      if (typeof part === 'string') {
        targets.push(part);
      }
    }
  }

  const index = (
    meta as {
      driverAdapterError?: { cause?: { constraint?: { index?: unknown } } };
    }
  ).driverAdapterError?.cause?.constraint?.index;
  if (typeof index === 'string') {
    targets.push(index);
  }

  return targets;
}

/**
 * 把 Prisma 的唯一约束冲突（P2002）翻译成 409。
 *
 * 为什么要自己处理：P2002 一路冒到全局异常过滤器会变成 500「服务器内部错误」，
 * 用户建了个重名的品类只看到一句看不懂的话。这里在 service 层就地转成
 * `ConflictException`，文案还能精确指出是哪个字段重复了。
 *
 * 非 P2002 的异常原样抛出——**不要在这里吞掉任何别的错误**，
 * 那会把真实故障伪装成「重名了」。
 */
export function rethrowIfUniqueViolation(
  error: unknown,
  fieldLabel: string,
): never {
  if (isUniqueViolation(error)) {
    throw new ConflictException(`${fieldLabel} 已被占用，换一个再试`);
  }
  throw error;
}
