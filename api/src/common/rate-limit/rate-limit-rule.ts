/**
 * 一条限流规则（窗口内允许的次数上限 + 窗口长度）。
 *
 * ## 为什么抽到 common
 *
 * 仓库里有两处限流，计数存的地方不同，但**规则语义必须一致**：
 *
 * - 认证（`modules/auth`）：进程内固定窗口计数（`RateLimitCounter`）；
 * - 游客查单（`modules/order`）：Redis 固定窗口计数（`RedisWindowCounter`）。
 *
 * 「一条规则 = 上限 + 窗口长度，窗口从**第一次**计数起算（不滑动）」
 * 这套语义两边必须一样，所以类型只留一份——否则各写一套之后，
 * 语义会悄悄漂移（有人改成滑动窗口、有人改成按小时对齐，都不会有人发现）。
 *
 * ⚠️ **规则值不归这里管**：每个场景的阈值写在各自的服务里
 * （`AuthThrottleService` / `GuestLookupThrottleService`），
 * 这里只定义「规则长什么样」。
 */
export interface RateLimitRule {
  /** 窗口内允许的次数上限；计数达到它即视为超限 */
  max: number;
  /** 窗口长度（毫秒），从窗口内**第一次**计数起算 */
  windowMs: number;
}
