import {
  ArgumentsHost,
  BadRequestException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { AllExceptionsFilter } from './all-exceptions.filter';
import { ERROR_CODES, ErrorCode } from './error-codes';
import { TenantScopeError } from '../tenant/tenant-scope.error';

interface ErrorBody {
  code: ErrorCode;
  message: string;
  details?: unknown;
  traceId: string;
}

/**
 * 直接调 `catch()`，用一个最小化的 ArgumentsHost 假体捕获响应。
 *
 * 不搭 Nest 应用：过滤器只依赖 `switchToHttp()` 的 request.header 与
 * response.status().json()，用假体足够，也让 NODE_ENV 能逐条用例切换。
 */
function runFilter(
  exception: unknown,
  traceId: string | undefined = undefined,
): { status: jest.Mock; body: ErrorBody; errorSpy: jest.SpyInstance } {
  const errorSpy = jest
    .spyOn(Logger.prototype, 'error')
    .mockImplementation(() => undefined);

  const json = jest.fn<void, [ErrorBody]>();
  const status = jest.fn().mockReturnValue({ json });
  const request = { header: jest.fn().mockReturnValue(traceId) };
  const host = {
    switchToHttp: () => ({
      getResponse: () => ({ status }),
      getRequest: () => request,
    }),
  } as unknown as ArgumentsHost;

  new AllExceptionsFilter().catch(exception, host);

  return { status, body: json.mock.calls[0][0], errorSpy };
}

/** 用真实的抛错文案构造，避免测试里手抄一份与实现脱节的字符串 */
function tenantScopeError(): TenantScopeError {
  return new TenantScopeError(
    '模型 User 是租户作用域的，禁止使用 findUnique：' +
      'Prisma 的 findUnique 只接受唯一字段，无法附加 tenantId 条件，会造成跨租户越权。' +
      '请改用 findFirst。',
  );
}

describe('AllExceptionsFilter 租户越权响应（安全审计 L7）', () => {
  const originalNodeEnv = process.env.NODE_ENV;

  afterEach(() => {
    process.env.NODE_ENV = originalNodeEnv;
    jest.restoreAllMocks();
  });

  describe('生产环境', () => {
    beforeEach(() => {
      process.env.NODE_ENV = 'production';
    });

    it('TenantScopeError → 稳定含糊文案，不含模型名/查询方法/SQL', () => {
      const { status, body } = runFilter(tenantScopeError(), 'trace-prod-1');

      expect(status).toHaveBeenCalledWith(403);
      expect(body.code).toBe(ERROR_CODES.TENANT_SCOPE_VIOLATION);
      // 客户端已有按 code 分支的逻辑，code 与 status 都不能变。
      expect(body.message).toBe('无权访问该数据');
      expect(body.traceId).toBe('trace-prod-1');

      // 内部实现细节一个都不能漏回客户端。
      expect(body.message).not.toContain('User');
      expect(body.message).not.toContain('findUnique');
      expect(body.message).not.toContain('tenantId');
      expect(JSON.stringify(body)).not.toContain('findUnique');
      expect(JSON.stringify(body)).not.toContain('User');
    });

    it('日志里仍保留完整原因与 traceId（排障入口不丢）', () => {
      const { errorSpy } = runFilter(tenantScopeError(), 'trace-prod-1');

      expect(errorSpy).toHaveBeenCalledTimes(1);
      const logged = (errorSpy.mock.calls[0] as [string])[0];
      expect(logged).toContain('trace-prod-1');
      expect(logged).toContain('findUnique');
      expect(logged).toContain('User');
    });
  });

  describe('非生产环境（开发 / 测试）', () => {
    it('TenantScopeError → 原样保留 exception.message，排障体验不变', () => {
      process.env.NODE_ENV = 'test';
      const exception = tenantScopeError();

      const { status, body } = runFilter(exception, 'trace-dev-1');

      expect(status).toHaveBeenCalledWith(403);
      expect(body.code).toBe(ERROR_CODES.TENANT_SCOPE_VIOLATION);
      expect(body.message).toBe(exception.message);
      expect(body.message).toContain('findUnique');
      expect(body.traceId).toBe('trace-dev-1');
    });
  });

  describe('普通 HttpException 行为完全不变（生产环境也不收紧）', () => {
    beforeEach(() => {
      process.env.NODE_ENV = 'production';
    });

    it('404 → status/code/message 与改动前一致', () => {
      const { status, body } = runFilter(
        new NotFoundException('店铺不存在'),
        'trace-404',
      );

      expect(status).toHaveBeenCalledWith(404);
      expect(body.code).toBe(ERROR_CODES.NOT_FOUND);
      expect(body.message).toBe('店铺不存在');
      expect(body.traceId).toBe('trace-404');
    });

    it('400 校验失败 → 数组压成「；」拼接，details 保留原始数组', () => {
      const { status, body } = runFilter(
        new BadRequestException({
          message: ['email 必须是邮箱', 'password 不能为空'],
        }),
        'trace-400',
      );

      expect(status).toHaveBeenCalledWith(400);
      expect(body.code).toBe(ERROR_CODES.VALIDATION_FAILED);
      expect(body.message).toBe('email 必须是邮箱；password 不能为空');
      expect(body.details).toEqual(['email 必须是邮箱', 'password 不能为空']);
    });

    it('未知异常 → 500 且绝不回显原始 message', () => {
      const { status, body } = runFilter(
        new Error('connect ECONNREFUSED 数据库密码 hunter2'),
        'trace-500',
      );

      expect(status).toHaveBeenCalledWith(500);
      expect(body.code).toBe(ERROR_CODES.INTERNAL_ERROR);
      expect(body.message).toBe('服务器内部错误');
      expect(JSON.stringify(body)).not.toContain('hunter2');
    });
  });
});
