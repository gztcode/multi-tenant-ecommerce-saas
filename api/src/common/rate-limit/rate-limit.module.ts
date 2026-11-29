import { Global, Module } from '@nestjs/common';

import { RedisWindowCounter } from './redis-window-counter';

/**
 * 限流基础设施模块（公用实现）。
 *
 * ⚠️ **@Global**：限流是横切能力，使用方分散在 auth / order 等模块，
 *    不该让每个业务模块都 import 一遍（更不该让业务模块互相 import）。
 *    与 `LockModule` / `QueueModule` / `MetricsModule` 同款。
 *
 * 这里只提供**计数原语**（`RedisWindowCounter`）；
 * 「算什么 key、阈值多少、命中了返回什么」由各业务服务自己决定
 * ——那是业务策略，不该由基础设施替所有人决定。
 */
@Global()
@Module({
  providers: [RedisWindowCounter],
  exports: [RedisWindowCounter],
})
export class RateLimitModule {}
