import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ValidationPipe } from '@nestjs/common';
import cookieParser from 'cookie-parser';
import { AppModule } from '../src/app.module';
import { TenantContextInterceptor } from '../src/modules/tenancy/tenant-context.interceptor';
import { http } from './helpers';

/**
 * 假出款网关「剧本端点」的入参校验（e2e）。
 *
 * ⚠️ **守的是「控制端点不能被任意形状的 JSON 驱动」**：
 *   这个端点以前用**内联对象类型**接 body →
 *   全局 `ValidationPipe` 遇到 `metatype === Object` 会**跳过校验** →
 *   `{"times":"abc"}` / `{"times":-1}` / `{"times":1e9}` 都能进来。
 *   假网关里 `Math.floor('abc')` → `NaN` → 计数恒为 0 →
 *   **失败剧本被静默吞掉**（测试「通过」但什么都没造出来）；
 *   `1e9` 则等于「接下来的打款永远失败」。
 *
 * ⚠️ **只测参数校验，不碰打款链路** —— 真正的出款失败链路在
 *   `payout-execution.e2e-spec.ts` 里测；这里只证明「脏参数进不来」。
 */

/** 平台超管账号（种子里已有这个账号） */
const FIXTURE_PLATFORM_ADMIN_EMAIL =
  process.env.SEED_PLATFORM_ADMIN_EMAIL ?? 'admin@platform.test';
/** 平台超管口令 */
const FIXTURE_PLATFORM_ADMIN_PASSWORD =
  process.env.SEED_PLATFORM_ADMIN_PASSWORD ?? 'Admin12345!';
/** 假出款网关的剧本端点 */
const FIXTURE_FAIL_NEXT_PATH = '/api/v1/pay/fake-payout/fail-next';

describe('假出款网关剧本端点入参校验 (e2e)', () => {
  let app: INestApplication;
  let adminToken: string;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api/v1');
    app.use(cookieParser());
    // ⚠️ **必须与 `src/main.ts` 里的全局管道一致** ——
    //    `whitelist` / `forbidNonWhitelisted` 才是「多余字段 400」的前提。
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    app.useGlobalInterceptors(app.get(TenantContextInterceptor));
    await app.init();

    const response = await http(app)
      .post('/api/v1/auth/login')
      .send({
        email: FIXTURE_PLATFORM_ADMIN_EMAIL,
        password: FIXTURE_PLATFORM_ADMIN_PASSWORD,
        scope: 'PLATFORM',
      })
      .expect(200);
    adminToken = (response.body as { accessToken: string }).accessToken;
  });

  afterAll(async () => {
    await app.close();
  });

  afterEach(async () => {
    // ⚠️ **每个用例后把剧本清干净** —— 假网关的状态在进程内，
    //    留着「接下来失败 N 次」会污染同进程后续用例。
    await http(app)
      .post(FIXTURE_FAIL_NEXT_PATH)
      .set('authorization', `Bearer ${adminToken}`)
      .send({ times: 0, unknownTimes: 0, amountOffset: 0 })
      .expect(200);
  });

  /** 调剧本端点（不带断言，方便逐个用例自己断言） */
  function armScenario(body: Record<string, unknown>) {
    return http(app)
      .post(FIXTURE_FAIL_NEXT_PATH)
      .set('authorization', `Bearer ${adminToken}`)
      .send(body);
  }

  it('times 不是数字 → 400（以前会被当成 0，失败剧本被静默吞掉）', async () => {
    const response = await armScenario({ times: 'abc' }).expect(400);
    expect(response.body).toMatchObject({ statusCode: 400 });
  });

  it('times 是负数 → 400（负次数没有意义）', async () => {
    const response = await armScenario({ times: -1 }).expect(400);
    expect(response.body).toMatchObject({ statusCode: 400 });
  });

  it('unknownTimes 是小数 → 400（次数必须是整数）', async () => {
    const response = await armScenario({ unknownTimes: 2.5 }).expect(400);
    expect(response.body).toMatchObject({ statusCode: 400 });
  });

  it('金额偏移超出上限 → 400（防溢出）', async () => {
    const response = await armScenario({ amountOffset: 100_000_001 }).expect(
      400,
    );
    expect(response.body).toMatchObject({ statusCode: 400 });
  });

  it('传了未声明的多余字段 → 400（forbidNonWhitelisted 生效）', async () => {
    const response = await armScenario({ foo: 1 }).expect(400);
    expect(response.body).toMatchObject({ statusCode: 400 });
  });

  it('合法入参 → 200，remaining 与设定一致', async () => {
    const response = await armScenario({ times: 1 }).expect(200);
    expect(response.body).toEqual({ remaining: 1 });
  });

  it('缺省 times → 200，remaining 为缺省语义 1', async () => {
    const response = await armScenario({}).expect(200);
    expect(response.body).toEqual({ remaining: 1 });
  });

  it('合法入参（负偏移 + 未知失败次数）→ 200', async () => {
    const response = await armScenario({
      times: 0,
      unknownTimes: 2,
      amountOffset: -500,
    }).expect(200);
    expect(response.body).toEqual({ remaining: 0 });
  });
});
