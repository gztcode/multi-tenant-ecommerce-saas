import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsInt, IsOptional, Max, Min } from 'class-validator';

/**
 * 假出款网关「剧本」的次数上限。
 *
 * ⚠️ **为什么是 100**：读 `FakePayoutProvider.armScenario()` 的实现可知，
 *    次数就是一个**逐次递减的计数器**（`toFiniteCount()` 兜底成非负整数），
 *    渠道每被调用一次减一。单张出款单最多失败 `PAYOUT_MAX_ATTEMPTS = 3` 次
 *    （见 `payout.worker.ts`，第 3 次失败后落 `FAILED`），
 *    但**一次装弹可以覆盖多张单**（e2e 里批量造失败的场景）→ 100 次足够用。
 *    再大就等于「接下来的打款永远失败」，那种状态**不该能从 HTTP 端点设定**
 *    —— 它会让所有商家卡在出不了款上，且没有任何办法靠重试排空。
 */
export const FAKE_PAYOUT_SCENARIO_MAX_TIMES = 100;

/**
 * 假出款网关「剧本」的金额偏移绝对值上限（整数分）。
 *
 * ⚠️ **为什么是 1 亿分（100 万元）**：金额一律整数分（见 `AGENTS.md`），
 *    偏移量是用来造「渠道返回的金额与请求的不一致」（护栏 X3）的，
 *    量级应该和真实订单金额可比 —— 本仓其它金额型 DTO
 *    （如 `create-coupon.dto.ts` 的 `value` / `minAmount`）用的也是
 *    `100_000_000` 这个上限，两边保持一致。
 *    更大的偏移会让 `input.amount + offset` 直接溢出到天文数字，
 *    造出来的「金额对不上」不再有诊断价值。
 */
export const FAKE_PAYOUT_SCENARIO_MAX_AMOUNT_OFFSET = 100_000_000;

/**
 * 假出款网关的剧本入参。
 *
 * ⚠️ **为什么必须是 DTO 而不是内联对象类型**：全局 `ValidationPipe`
 *    开着 `whitelist` / `forbidNonWhitelisted` / `transform`
 *    （见 `src/main.ts`），但它对 `metatype === Object`（内联类型）**直接跳过校验**：
 *    `{"times":"abc"}`、`{"times":-1}`、`{"times":1e9}` 都能原样进到
 *    `armScenario()`。
 *    - `"abc"` → `Math.floor('abc')` → `NaN` → 计数恒为 0
 *      → **失败剧本被静默吞掉**（测试「通过」但什么都没造出来）；
 *    - `1e9` → 等于「接下来的打款永远失败」。
 *
 * ⚠️ **三个字段的缺省语义保持不变**：`times` 缺省 1（确定失败一次）、
 *    `unknownTimes` 缺省 0（不造结果未知）、`amountOffset` 缺省 0（不偏移）。
 */
export class FakePayoutScenarioDto {
  /**
   * 接下来几次失败（**确定失败**，可安全重试）。
   *
   * ⚠️ **阶段 6b 起语义变了**：原来失败一律可重试；现在「可重试」对应
   *    `definitive: true`。要造「结果未知（不能重试）」用 `unknownTimes`。
   */
  @ApiPropertyOptional({
    description:
      '接下来「确定失败」（渠道明确拒付、可安全重试）的次数，不传 = 1',
    minimum: 0,
    maximum: FAKE_PAYOUT_SCENARIO_MAX_TIMES,
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(FAKE_PAYOUT_SCENARIO_MAX_TIMES)
  times?: number;

  /** 接下来几次失败且**结果未知**（超时 / 网络中断，不能自动重试） */
  @ApiPropertyOptional({
    description: '接下来「失败且结果未知」（不能自动重试）的次数，不传 = 0',
    minimum: 0,
    maximum: FAKE_PAYOUT_SCENARIO_MAX_TIMES,
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(FAKE_PAYOUT_SCENARIO_MAX_TIMES)
  unknownTimes?: number;

  /**
   * 金额偏移（整数分，**允许为负**）。
   *
   * ⚠️ **允许负数**：它是「偏移量」不是「金额」——
   *    正负两个方向都要能造出「渠道金额与请求对不上」（护栏 X3）。
   */
  @ApiPropertyOptional({
    description: '金额偏移（整数分，可为负），不传 = 0',
    minimum: -FAKE_PAYOUT_SCENARIO_MAX_AMOUNT_OFFSET,
    maximum: FAKE_PAYOUT_SCENARIO_MAX_AMOUNT_OFFSET,
  })
  @IsOptional()
  @IsInt()
  @Min(-FAKE_PAYOUT_SCENARIO_MAX_AMOUNT_OFFSET)
  @Max(FAKE_PAYOUT_SCENARIO_MAX_AMOUNT_OFFSET)
  amountOffset?: number;
}
